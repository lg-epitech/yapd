import { JSONSchema, Schema } from "effect"
import type { Catalog } from "../Launcher.ts"
import type { Decision, Evidence } from "./Outcome.ts"
import { spokenText } from "./SpokenText.ts"
import type { Store, Playback } from "./Store.ts"
import type { ThreadRef, Tool, ToolContext } from "./Types.ts"

type State = "authorized" | "monitoring" | "blocked_on_user" | "answer_ready" | "delivered" | "settled" | "failed" | "cancelled"
interface Item {
  id: string
  state: State
  topic: string
  scope: string
  grantId: string
  authorizingTurnId: string
  revision: number
  revoked: boolean
  machine: string
  project: string
  threadId?: string
  messageId?: string
  dependsOn?: string
  followups: number
  started: number
  unavailable?: number
  version?: string
  partial?: string
  speech?: string
  responseId?: string
  unheardTail?: string
  stalled?: boolean
  blockerId?: string
  keepOpen?: boolean
  settlement?: string
}

interface Options {
  store: Store
  conversationId: string
  tools: ReadonlyArray<Tool>
  catalogs: () => Promise<Array<{ machine: string; projects: Catalog["projects"] }>>
  inspect: (ref: ThreadRef) => Promise<Evidence>
  evaluate: (scope: string, answer: string, signal: AbortSignal) => Promise<Decision>
  ready: () => boolean
  announce: (responseId: string, text: string) => boolean
}

const word = Schema.String.pipe(Schema.nonEmptyString(), Schema.maxLength(512))
const Pursue = Schema.Struct({
  topic: word, project: word, machine: Schema.optional(word), prompt: Schema.String.pipe(Schema.nonEmptyString(), Schema.maxLength(100000)),
  kind: Schema.Literal("investigation", "edit", "external"), dependsOn: Schema.optional(word), continueId: Schema.optional(word),
})
const Manage = Schema.Struct({ id: word, action: Schema.Literal("cancel", "acknowledge", "repeat", "reopen", "resume", "keep_open") })
const terminal = (item: Item) => ["failed", "cancelled", "settled", "delivered"].includes(item.state)
const target = (item: Item) => ({ machine: item.machine, threadId: item.threadId })
const refused = (reason: string) => ({ status: "refused", reason })
const same = (item: Item, ref: ThreadRef) => item.threadId === ref.id && item.machine === ref.machine
const humanOnly = /\b(merge(?! request)|deploy|delete|destroy|force[ -]?push|approve|secret|password|retry|stop (the )?run)\b/i

// The T3 launcher has no read-only sandbox. Only schedule fixed queries,
// never text extracted by a model from an arbitrary part of an utterance.
function deferredQuery(text: string, scope: string) {
  const match = /^(?:once|after|when) [^,;.?!]+?(?:,| finishes| completes| is done)\s+(?:then )?((?:check|inspect|verify|report)(?: the)? (data|migration|build|test|ci|review|migration status|test results|build status|ci status|review status)|run the migration check)[.!]?$/i.exec(text.trim())
  if (!match || match[1]!.toLowerCase() !== scope.trim().replace(/[.!]$/, "").toLowerCase()) return
  const subject = match[2]?.toLowerCase() ?? "migration status"
  return "Read-only. Inspect existing evidence for the " + subject + " and report findings. Do not execute changes or take external actions."
}

export class Work {
  private readonly items = new Map<string, Item>()
  private readonly controller = new AbortController()
  private readonly running = new Set<string>()
  private readonly db
  private epoch = 0

  constructor(private readonly options: Options) {
    this.db = options.store.database
    this.db.exec(`create table if not exists work_item (
      id text primary key, conversation_id text not null, state text not null, data text not null
    ) strict;
    create table if not exists work_step (
      item_id text not null, ordinal integer not null, grant_id text not null, authorizing_turn_id text not null,
      revision integer not null, action text not null, receipt text, primary key(item_id, ordinal)
    ) strict;`)
    for (const row of this.db.query<{data: string}, [string]>("select data from work_item where conversation_id=?").all(options.conversationId)) {
      const item: Item = JSON.parse(row.data)
      this.items.set(item.id, item)
      if (!terminal(item) && this.db.query("select 1 from work_step where item_id=? and receipt is null").get(item.id))
        this.fail(item, "The previous command is unconfirmed. I haven't retried it.")
      else if (item.state === "authorized" && !item.dependsOn) this.fail(item, "The launch was interrupted. I haven't retried it.")
      if (item.responseId) {
        const receipt = options.store.getPlayback(options.conversationId, item.responseId)
        if (receipt) this.playback(receipt)
      }
    }
  }

  private save(item: Item) {
    this.items.set(item.id, item)
    this.db.query("insert into work_item values (?,?,?,?) on conflict(id) do update set state=excluded.state,data=excluded.data")
      .run(item.id, this.options.conversationId, item.state, JSON.stringify(item))
  }

  context() {
    const all = [...this.items.values()].reverse()
    return [...all.filter(i => !terminal(i)), ...all.filter(terminal).slice(0, 6)].map(i => ({
      id: i.id, topic: i.topic, ...target(i), project: i.project, state: i.state, dependsOn: i.dependsOn,
      scope: i.scope.slice(0, 2000), update: i.speech, unheardTail: i.unheardTail,
    }))
  }

  tracks(ref: ThreadRef) {
    return [...this.items.values()].some(i => same(i, ref) && !terminal(i))
  }

  // Automatic settlement requires this item's own launch. A message receipt
  // or a legacy ownership flag cannot establish who opened a thread.
  private opened(machine: string, threadId: string, itemId?: string): boolean {
    return this.db.query(`select 1 from work_step s join work_item i on i.id = s.item_id
      where i.conversation_id = ? and (? is null or s.item_id = ?)
        and s.ordinal = 0 and s.action = 'start_thread'
        and json_extract(s.receipt, '$.status') = 'accepted'
        and json_extract(s.receipt, '$.machine') = ?
        and json_extract(s.receipt, '$.threadId') = ? limit 1`)
      .get(this.options.conversationId, itemId ?? null, itemId ?? null, machine, threadId) !== null
  }

  private update(item: Item, state: State, speech?: string) {
    item.state = state
    delete item.responseId
    delete item.unheardTail
    if (speech) item.speech = speech
    else delete item.speech
    if (["settled", "failed", "cancelled"].includes(state)) item.revoked = true
    this.save(item)
    this.options.store.append(this.options.conversationId, "work_state", { id: item.id, state, grantId: item.grantId, revoked: item.revoked })
  }

  private fail(item: Item, reason: string) {
    this.update(item, "failed", [item.topic, item.partial, reason].filter(Boolean).join(". "))
  }

  stop() {
    this.epoch++
    for (const item of this.items.values()) {
      if (!terminal(item)) this.update(item, "cancelled")
      else if (!item.revoked) { item.revoked = true; this.save(item) }
    }
  }

  async close() {
    this.controller.abort()
    while (this.running.size) await Bun.sleep(10)
  }

  private tool(name: string) {
    const tool = this.options.tools.find(t => t.name === name)
    if (!tool) throw new Error("Missing adapter " + name)
    return tool
  }

  private async manage(args: typeof Manage.Type, context: ToolContext) {
    const item = this.items.get(args.id)
    if (!item) return refused("Unknown outcome.")
    switch (args.action) {
      case "cancel":
        this.update(item, "cancelled")
        break
      case "acknowledge":
        if (item.state !== "answer_ready") return refused("There is no answer to acknowledge.")
        this.update(item, "delivered")
        break
      case "repeat":
        if (!item.speech) return refused("There is no update to repeat.")
        delete item.responseId
        this.save(item)
        break
      case "keep_open":
        item.keepOpen = true
        this.save(item)
        break
      case "resume":
        if (item.state !== "blocked_on_user") return refused("This outcome is not blocked.")
        delete item.version
        delete item.blockerId
        this.update(item, "monitoring")
        break
      case "reopen": {
        if (!item.threadId || item.state !== "settled") return refused("This outcome is not settled.")
        const result = await this.tool("settle_thread").execute({ ...target(item), settled: false }, context) as { confirmed?: boolean }
        if (result.confirmed) this.update(item, "delivered")
        return result
      }
    }
    return { status: item.state, id: item.id }
  }

  private async pursue(args: typeof Pursue.Type, context: ToolContext) {
    const projects = (await this.options.catalogs()).flatMap(({ machine, projects }) => projects
      .filter(p => (!args.machine || machine === args.machine) && [p.name, p.path].some(s => s.toLowerCase() === args.project.toLowerCase()))
      .map(p => ({ machine, ...p })))
    const relevant = (i: Item) => projects.some(p => p.machine === i.machine && (p.path === i.project || p.name === i.project))
    const matches = [...this.items.values()].filter(i => !terminal(i) && i.threadId && i.topic.toLowerCase() === args.topic.toLowerCase()
      && relevant(i))
    if (!args.continueId && !args.dependsOn && matches.length > 1) return refused("Several active outcomes match. Clarify the topic.")
    const owner = args.continueId ? this.items.get(args.continueId) : args.dependsOn ? undefined : matches[0]
    if (args.continueId && (!owner?.threadId || args.dependsOn || !relevant(owner)))
      return refused("The continuation target does not match. Clarify the topic.")
    if (owner?.threadId) {
      if (["cancelled", "failed"].includes(owner.state)) return refused("Start a fresh outcome after cancellation or failure.")
      const live = await this.options.inspect({ machine: owner.machine, id: owner.threadId })
      if (live.busy || live.blocker || live.settled) return refused("The earlier work is still busy, blocked or settled. Check its status first.")
      return this.start("send_message", { ...target(owner), text: args.prompt }, context, args.topic, owner)
    }
    const focused = projects.filter(p => p.machine === context.focus?.machine)
    const project = projects.length === 1 ? projects[0] : focused.length === 1 ? focused[0] : undefined
    if (!project) return { status: "clarify", reason: "Choose a reachable project.", candidates: projects.map(p => [p.machine, p.path]) }
    const launch = { machine: project.machine, project: project.path, prompt: args.prompt, ...(args.kind === "edit" && project.repository ? { worktree: true } : {}) }
    if (args.dependsOn && (!this.items.has(args.dependsOn) || args.kind !== "investigation" || !deferredQuery(context.userText, args.prompt)))
      return refused("Only fixed checks of data, migrations, tests, builds, CI or reviews can be scheduled. Ask for a fresh instruction after the prerequisite. Do not send it now.")
    return this.start("start_thread", launch, context, args.topic, undefined, args.dependsOn)
  }

  private async start(name: string, args: Record<string, unknown>, context: ToolContext, topic?: string, owner?: Item, dependsOn?: string) {
    await context.waitForWrite()
    const turn = this.options.store.getTurn(context.conversationId, context.turnId)
    if (!turn || turn.revision !== context.revision || !context.canWrite() || context.authorization !== "user") return refused("A live user request is required.")
    if (!args || typeof args !== "object") return refused("Missing dispatch parameters.")
    const scope = args.prompt ?? args.text
    if (typeof scope !== "string" || typeof args.machine !== "string") return refused("Missing scope or machine.")
    if (typeof args.threadId === "string") {
      const ref = { machine: args.machine, id: args.threadId }
      owner ??= [...this.items.values()].reverse().find(i => same(i, ref) && !terminal(i))
    }
    const previous = owner && !terminal(owner) ? owner : undefined
    const item: Item = {
      id: previous?.id ?? crypto.randomUUID(), grantId: crypto.randomUUID(), authorizingTurnId: turn.turnId, revision: turn.revision,
      state: "authorized", topic: topic ?? previous?.topic ?? scope.slice(0, 90),
      scope: previous ? previous.scope + "\nUser update: " + scope : scope,
      machine: args.machine, project: owner?.project ?? String(args.project ?? ""),
      ...(previous?.partial ? { partial: previous.partial } : {}),
      ...(owner?.keepOpen ? { keepOpen: true } : {}),
      followups: previous?.followups ?? 0, revoked: false, started: Date.now(),
      ...(dependsOn ? { dependsOn } : {}), ...(typeof args.threadId === "string" ? { threadId: args.threadId } : {}),
    }
    if (previous) {
      // Negative ordinals keep live updates separate from the automatic budget.
      const ordinal = this.db.query<{ n: number }, [string]>("select min(ordinal)-1 n from work_step where item_id=?").get(previous.id)!.n
      return this.dispatch(item, ordinal, name, args, context, previous)
    }
    this.save(item)
    if (dependsOn) return { status: "waiting_for_dependency", workItemId: item.id }
    return this.dispatch(item, 0, name, args, context)
  }

  catalog(): Tool[] {
    const tools = this.options.tools.map(tool => {
      if (tool.name === "settle_thread") return {
        ...tool, description: "Only settle threads opened by yapd. " + tool.description,
        execute: async (args: unknown, ctx: ToolContext) => {
          const input = args as { machine?: unknown; threadId?: unknown; settled?: unknown } | null
          if (input?.settled !== false && (typeof input?.machine !== "string" || typeof input.threadId !== "string" || !this.opened(input.machine, input.threadId)))
            return refused("I can only settle threads I opened.")
          return tool.execute(args, ctx)
        },
      }
      if (!["start_thread", "send_message"].includes(tool.name)) return tool
      return { ...tool, execute: (args: unknown, ctx: ToolContext) => this.start(tool.name, args as Record<string, unknown>, ctx) }
    })
    return [...tools, {
      name: "pursue_work", mode: "write", parameters: { ...JSONSchema.make(Pursue) },
      description: "Delegate an outcome. Use a short topic, catalog project name/path and self-contained prompt with all criteria and constraints. Omit machine unless clear. continueId reuses an idle work item. For a dependent investigation give dependsOn work ID and exact read-only clause from this utterance.",
      execute: async (args, ctx) => {
        const parsed = Schema.decodeUnknownOption(Pursue, { onExcessProperty: "error" })(args)
        if (parsed._tag === "None") return refused("Invalid outcome.")
        return this.pursue(parsed.value, ctx)
      },
    }, {
      name: "manage_work", mode: "write", parameters: { ...JSONSchema.make(Manage) },
      description: "Manage a work item by ID on explicit user instruction. Cancel revokes follow-ups without interrupting an active run. Acknowledge only a heard or dismissed answer. Repeat queues the retained update. Resume after resolving a blocker. Reopen reverses automatic settlement.",
      execute: async (args, ctx) => {
        const parsed = Schema.decodeUnknownOption(Manage, { onExcessProperty: "error" })(args)
        if (parsed._tag === "None" || ctx.authorization !== "user" || !ctx.canWrite()) return refused("Invalid work action.")
        return this.manage(parsed.value, ctx)
      },
    }]
  }

  private async dispatch(item: Item, ordinal: number, name: string, args: unknown, context: ToolContext, previous?: Item) {
    if (!context.canWrite() || item.revoked) return refused("Authorization ended.")
    const step = this.db.query("insert or ignore into work_step values (?,?,?,?,?,?,null)")
      .run(item.id, ordinal, item.grantId, item.authorizingTurnId, item.revision, name)
    if (!step.changes) return refused("This command has already been attempted.")
    if (name === "send_message" && ordinal > 0) item.followups = ordinal
    if (!previous) this.save(item)
    const result = await this.tool(name).execute(args, context).catch(() => ({ status: "unknown" })) as {
      status: string; threadId?: string; messageId?: string; confirmed?: boolean
    }
    this.db.transaction(() => {
      this.db.query("update work_step set receipt=? where item_id=? and ordinal=?").run(JSON.stringify(result), item.id, ordinal)
      this.options.store.append(this.options.conversationId, "work_receipt", {
        id: item.id, ordinal, grantId: item.grantId, authorizingTurnId: item.authorizingTurnId,
        revision: item.revision, authorization: context.authorization, name, result,
      })
      if (item.revoked || previous?.revoked || previous && this.items.get(item.id) !== previous) return
      if (previous) {
        if (result.status !== "accepted" || !result.threadId) {
          if (result.status === "unknown") this.fail(previous, "I couldn't verify the update. I haven't retried it.")
          return
        }
        previous.revoked = true
      }
      if (name === "settle_thread") {
        item.settlement = result.status
        if (result.status === "accepted" && result.confirmed) this.update(item, "settled")
        else this.save(item)
      } else if (result.status === "accepted" && result.threadId) {
        item.threadId = result.threadId
        if (result.messageId) item.messageId = result.messageId
        delete item.version
        this.update(item, "monitoring")
      } else if (ordinal === 0 && !item.dependsOn) this.update(item, "failed")
      else this.fail(item, "I couldn't confirm the next step. I haven't retried it.")
    }).immediate()
    return { ...result, workItemId: item.id }
  }

  private async delegated(item: Item, ordinal: number, current: () => boolean) {
    const turn = this.options.store.getTurn(this.options.conversationId, item.authorizingTurnId)
    if (!turn || turn.revision !== item.revision) return
    const grant = item.grantId
    const allowed = () => current() && !item.revoked && grant === item.grantId
    const assertCurrent = () => { if (!allowed()) throw new Error("The delegated grant is no longer active.") }
    const context: ToolContext = {
      ...turn, authorization: "delegated_grant", invocationId: `work:${item.id}:${ordinal}`,
      signal: this.controller.signal, canWrite: allowed, isCurrent: allowed, assertCurrent, waitForWrite: async () => assertCurrent(),
    }
    if (!allowed()) return
    if (ordinal === 0 && item.dependsOn && item.state === "authorized") {
      const prompt = deferredQuery(turn.userText, item.scope)
      if (!prompt) return this.fail(item, "The deferred request requires fresh authorization.")
      await this.dispatch(item, ordinal, "start_thread", {
        machine: item.machine, project: item.project, prompt,
      }, context)
    } else if (ordinal === 4 && item.state === "delivered" && item.threadId && this.opened(item.machine, item.threadId, item.id)) {
      await this.dispatch(item, ordinal, "settle_thread", { ...target(item), settled: true }, context)
    } else if (item.state === "monitoring" && ordinal === item.followups + 1 && ordinal <= 3) {
      // Only a fixed nudge. Never interpolate a worker's answer or evaluator output.
      await this.dispatch(item, ordinal, "send_message", { ...target(item), text:
        `Follow-up ${ordinal} of 3. Finish the unanswered parts of the original request within its original constraints. Read-only verification only. Do not retry writes, approve, disclose secrets or take new actions. Give evidence or the exact blocker.` }, context)
    }
  }

  playback(receipt: Playback) {
    const item = [...this.items.values()].find(i => i.responseId === receipt.responseId)
    if (!item?.speech || item.state !== "answer_ready") return
    const spoken = spokenText(item.speech)
    if (receipt.state === "finished" && receipt.playedText?.trim() === spoken.trim()) this.update(item, "delivered")
    else {
      item.unheardTail = spoken.slice(receipt.playedText?.length ?? 0)
      this.save(item)
    }
  }

  async tick() {
    if (this.controller.signal.aborted || !this.options.ready()) return
    const revision = this.options.store.revision(this.options.conversationId)
    const epoch = this.epoch
    for (const item of this.items.values()) {
      if (this.running.has(item.id)) continue
      const state = item.state
      const current = () => !this.controller.signal.aborted && this.options.ready() && this.epoch === epoch
        && this.options.store.revision(this.options.conversationId) === revision && item.state === state
      if (!current()) return
      this.running.add(item.id)
      try {
        await this.advance(item, current)
      } catch {
        if (current()) {
          item.unavailable ??= Date.now()
          if (Date.now() - item.unavailable > 120000 && !terminal(item)) this.fail(item, "I couldn't verify the worker's result.")
          else this.save(item)
        }
      } finally { this.running.delete(item.id) }
    }
  }

  private async advance(item: Item, current: () => boolean) {
    if (item.blockerId && item.state === "blocked_on_user" && item.threadId) {
      const live = await this.options.inspect({ machine: item.machine, id: item.threadId })
      if (!current() || live.muted) return
      if (!live.blocker) {
        delete item.version
        delete item.blockerId
        return this.update(item, "monitoring")
      }
      const speech = item.topic + ". " + live.blocker.slice(0, 500)
      const id = live.blockerId ?? live.blocker
      if (item.blockerId !== id) {
        item.blockerId = id
        this.update(item, "blocked_on_user", speech)
      }
      if (item.responseId) return
    }
    if (item.speech && !item.responseId) {
      if (!item.blockerId && item.threadId && item.state !== "failed") {
        const live = await this.options.inspect({ machine: item.machine, id: item.threadId })
        if (!current() || live.muted) return
        if (item.state === "answer_ready" && (live.busy || live.blocker || live.version !== item.version || live.messageId !== item.messageId)) {
          delete item.version
          return this.update(item, "monitoring")
        }
      }
      const id = crypto.randomUUID()
      if (this.options.announce(id, item.speech)) { item.responseId = id; this.save(item) }
      return
    }
    if (item.revoked || item.state === "blocked_on_user" || item.state === "answer_ready") return
    if (item.state === "authorized") {
      const parent = item.dependsOn && this.items.get(item.dependsOn)
      if (!parent) return
      if (["failed", "cancelled"].includes(parent.state)) this.fail(item, "The prerequisite didn't finish.")
      else if (["answer_ready", "delivered", "settled"].includes(parent.state)) await this.delegated(item, 0, current)
      return
    }
    if (!item.threadId || item.state === "delivered" && (item.keepOpen || item.settlement && item.settlement !== "accepted" || !this.opened(item.machine, item.threadId, item.id))) return
    const ref = { machine: item.machine, id: item.threadId }
    const live = await this.options.inspect(ref)
    if (!current()) return
    if (item.state === "delivered") {
      if (live.settled && item.settlement === "accepted") this.update(item, "settled")
      else if (!live.busy && !live.blocker && !live.settled && !item.settlement && !this.tracks(ref)
        && live.version === item.version && live.messageId === item.messageId) await this.delegated(item, 4, current)
      return
    }
    if (live.muted) return
    if (live.messageId === item.messageId && item.unavailable && live.busy) { delete item.unavailable; this.save(item) }
    if (live.blocker) {
      item.blockerId = live.blockerId ?? live.blocker
      return this.update(item, "blocked_on_user", item.topic + ". " + live.blocker.slice(0, 500))
    }
    if (live.busy || item.version === live.version) {
      if (!item.stalled && Date.now() - item.started > 900000) {
        item.stalled = true
        this.update(item, "monitoring", item.topic + " is still running. I'll keep checking.")
      }
      return
    }
    if (live.failed) return this.fail(item, live.failed.slice(0, 400))
    if (live.settled) return this.update(item, "cancelled")
    if (!item.messageId || live.messageId !== item.messageId) throw new Error("Waiting for the accepted message.")
    const decision = await this.options.evaluate(item.scope, [item.partial, live.answer].filter(Boolean).join("\n"), this.controller.signal)
    if (!current()) return
    const check = await this.options.inspect(ref)
    if (!current() || check.answer !== live.answer || check.version !== live.version || check.busy || check.blocker || check.messageId !== item.messageId || check.muted) return
    delete item.unavailable
    item.version = live.version
    this.options.store.append(this.options.conversationId, "work_evaluation", { id: item.id, state: decision.state, version: live.version })
    switch (decision.state) {
      case "still_working": this.save(item); return
      case "blocked_on_user": return this.update(item, "blocked_on_user", decision.speech)
      case "failed_or_exhausted": return this.update(item, "failed", decision.speech)
      case "answer_ready": return this.update(item, "answer_ready", decision.speech)
      case "needs_followup":
        item.partial = decision.speech
        if (item.followups >= 3) return this.fail(item, "I reached the follow-up limit.")
        if (humanOnly.test(item.scope)) return this.update(item, "blocked_on_user", decision.speech)
        await this.delegated(item, item.followups + 1, current)
    }
  }
}
