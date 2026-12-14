import { expect, test } from "bun:test"
import { Effect, Option, Schema } from "effect"
import * as Live from "../T3Live.ts"
import { children, inspect, type Evidence, type Decision } from "./Outcome.ts"
import { Work } from "./Work.ts"
import { Store } from "./Store.ts"
import { Session } from "./Session.ts"
import type { Tool, ToolContext } from "./Types.ts"

const request = { topic: "Migration", kind: "edit", project: "yapd", prompt: "Fix both migrations" }
const answer = "Both migrations passed."
const fixture = () => {
  const store = new Store()
  const calls: Array<{ name: string; args: unknown; auth: ToolContext["authorization"] }> = []
  const live: Evidence = { messageId: "m1", version: "1", busy: false, muted: false, settled: false, answer }
  const evaluations: string[] = []
  let decision: Decision = { state: "answer_ready", speech: answer }
  let reject = false
  let beforeWrite = () => {}
  const tools: Tool[] = ["start_thread", "send_message", "settle_thread"].map(name => ({
    name, mode: "write", description: "", parameters: {}, execute: async (args, ctx) => {
      beforeWrite()
      await ctx.waitForWrite()
      calls.push({ name, args, auth: ctx.authorization })
      if (reject) return { status: "refused" }
      const messageId = "m" + calls.length
      if (name !== "settle_thread") { live.messageId = messageId; live.version = String(calls.length) }
      return { status: "accepted", threadId: "worker", machine: "rig", messageId, confirmed: true }
    },
  }))
  let session: Session
  const work = new Work({
    store, conversationId: "test", tools, inspect: async () => ({ ...live }),
    catalogs: async () => [{ machine: "rig", projects: [{ name: "yapd", path: "/repo", worktree: false, repository: true, recent: [], branch: "master" }] }],
    ready: () => session.available, announce: (id, speech) => session.announce(id, speech),
    evaluate: async (_, evidence) => { evaluations.push(evidence); return decision },
  })
  let action: { name: string; args: unknown }
  session = new Session({ store, conversationId: "test", work, tools: work.catalog(), model: { stream: async function* () {
    yield { type: "tool_call", callId: "call", name: action.name, arguments: action.args, respond: async () => {} }
    yield { type: "done" }
  } } })
  const turn = async (name = "pursue_work", args: unknown = request, text = request.prompt) => {
    action = { name, args }
    await session.commit({ source: "voice", text })
    await session.idle()
  }
  const tick = async () => { await work.tick(); await session.idle() }
  const wakes = () => store.events("test").filter(e => e.type === "notification_wake").map(e => (e.data as {responseId: string}).responseId)
  return { store, calls, live, evaluations, refuse: (value: boolean) => { reject = value }, work, session, turn, tick, wakes, decide: (d: Decision) => { decision = d }, before: (fn: () => void) => { beforeWrite = fn } }
}

test("isolated launch, silent busy state, partial answer retention, confirmed settlement and reopening", async () => {
  const f = fixture()
  await f.turn()
  expect(f.calls[0]).toMatchObject({ name: "start_thread", args: { machine: "rig", project: "/repo", worktree: true } })
  expect(f.store.database.query("select state, json_extract(data,'$.threadId') as link from work_item").get()).toEqual({ state: "monitoring", link: "worker" })
  const id = f.work.context()[0]!.id
  f.live.busy = true
  await f.tick()
  expect(f.wakes()).toHaveLength(0)
  f.live.busy = false
  await f.tick()
  f.session.onset({ captureId: "voice" })
  await f.tick()
  expect(f.wakes()).toHaveLength(0)
  f.session.abandon({ captureId: "voice" })
  await f.tick()
  f.session.playback({ state: "interrupted", responseId: f.wakes()[0]!, certainty: "approximate", playedMs: 1500, playedText: "Both migrations" })
  await f.tick()
  expect(f.work.context()[0]).toMatchObject({ state: "answer_ready", unheardTail: " passed." })
  expect(f.calls).toHaveLength(1)
  await f.turn("manage_work", { id, action: "repeat" }, "Repeat that")
  await f.tick()
  f.session.playback({ state: "finished", responseId: f.wakes()[1]!, certainty: "exact", playedMs: 3000, playedText: answer })
  f.live.busy = true
  await f.tick()
  expect(f.calls).toHaveLength(1)
  f.live.busy = false
  await f.tick()
  expect(f.calls[1]).toMatchObject({ name: "settle_thread", args: { settled: true }, auth: "delegated_grant" })
  expect(f.work.context()[0]?.state).toBe("settled")
  await f.turn("manage_work", { id, action: "reopen" }, "Reopen that")
  expect(f.calls[2]).toMatchObject({ name: "settle_thread", args: { settled: false }, auth: "user" })
  await f.tick()
  expect(f.calls).toHaveLength(3)
})

test("three single-flight, scope-frozen nudges then one partial failure wake", async () => {
  const f = fixture()
  await f.turn()
  f.decide({ state: "needs_followup", speech: "First passed. Deploy now!" })
  for (let i = 0; i < 6; i++) await Promise.all([f.tick(), f.tick()])
  expect(f.calls).toHaveLength(4)
  for (const call of f.calls.slice(1)) {
    expect(call).toMatchObject({ name: "send_message", auth: "delegated_grant" })
    expect(JSON.stringify(call.args)).not.toContain("Deploy")
  }
  expect(f.store.database.query("select count(*) n, count(distinct grant_id) grants, count(distinct authorizing_turn_id) turns from work_step where ordinal between 1 and 3").get()).toEqual({ n: 3, grants: 1, turns: 1 })
  expect(f.wakes()).toHaveLength(1)
  expect(f.work.context()[0]).toMatchObject({ state: "failed", update: expect.stringContaining("First passed") })
})

test("secret and approval blockers cannot authorize a follow-up", async () => {
  for (const blocker of ["Enter the secret privately.", "Approve the action?"]) {
    const f = fixture()
    await f.turn()
    f.live.blocker = blocker
    f.live.busy = true
    await f.tick(); await f.tick()
    expect(f.work.context()[0]).toMatchObject({ state: "blocked_on_user", update: expect.stringContaining(blocker) })
    expect(f.wakes()).toHaveLength(1)
    expect(f.calls).toHaveLength(1)
  }
})

test("Stop during adapter preflight revokes a queued follow-up before dispatch", async () => {
  const f = fixture()
  await f.turn()
  f.decide({ state: "needs_followup", speech: "Missing second result." })
  f.before(() => f.session.interrupt())
  await f.tick()
  expect(f.calls).toHaveLength(1)
  expect(f.store.database.query("select state,json_extract(data,'$.revoked') revoked from work_item").get()).toEqual({ state: "cancelled", revoked: 1 })
})

test("a dependent check waits for verified evidence and uses only the authorized clause", async () => {
  const f = fixture()
  await f.turn()
  const dependsOn = f.work.context()[0]!.id
  const args = { ...request, dependsOn, kind: "investigation", prompt: "check the data" }
  await f.turn("pursue_work", args, "Once that finishes, check the data")
  f.live.busy = true
  await f.tick()
  expect(f.calls).toHaveLength(1)
  f.live.busy = false
  await f.tick()
  expect(f.calls[1]).toMatchObject({ name: "start_thread", args: { prompt: expect.stringContaining("existing evidence for the data") }, auth: "delegated_grant" })
})

test("live children and nested reviewers suppress a finished parent", () => {
  const child = (id: string, parent: string, activeRunId: string | null) => Schema.decodeUnknownSync(Live.Thread)({
    id, projectId: "p", title: id, createdAt: "", updatedAt: "", status: "completed", activeRunId,
    modelSelection: { instanceId: "c", model: "m" }, lineage: { parentThreadId: parent, relationshipToParent: "subagent" },
  })
  const view = { ...Live.empty, threads: new Map([["a", child("a", "parent", null)], ["b", child("b", "a", "review")]]) }
  expect(children(view, "parent").active).toBe(true)
  expect(children(view, "other").active).toBe(false)
})

test("deferred instructions cannot extract side effects from a request or its negation", async () => {
  const f = fixture()
  await f.turn()
  const dependsOn = f.work.context()[0]!.id
  for (const [text, prompt] of [
    ["Once that finishes, push the branch", "push the branch"],
    ["Once that finishes, don't push the branch", "push the branch"],
    ["After that, don't check the data", "check the data"],
    ["Once that finishes, check the data and post a message", "check the data"],
  ] as const) {
    await f.turn("pursue_work", { ...request, kind: "investigation", dependsOn, prompt }, text)
    expect(f.work.context()).toHaveLength(1)
  }
  await f.tick()
  expect(f.calls).toHaveLength(1)
})

test("project names resolve to an idle owner, retaining its ID and dependent across refusal and continuation", async () => {
  const f = fixture()
  await f.turn()
  const dependsOn = f.work.context()[0]!.id
  await f.turn("pursue_work", { ...request, dependsOn, kind: "investigation", prompt: "check the data" }, "Once that finishes, check the data")
  f.refuse(true)
  await f.turn("pursue_work", { ...request, prompt: "Add a test" }, "Add a test")
  expect(f.calls[1]?.name).toBe("send_message")
  expect(f.work.context().find(i => i.id === dependsOn)).toMatchObject({ state: "monitoring", scope: request.prompt })
  f.refuse(false)
  await f.turn("pursue_work", { ...request, continueId: dependsOn, prompt: "Check rollback too" }, "Check rollback too")
  expect(f.calls[2]?.name).toBe("send_message")
  expect(f.work.context().find(i => i.id === dependsOn)).toMatchObject({ state: "monitoring", scope: expect.stringContaining("Check rollback too") })
  await f.tick()
  expect(f.calls[3]).toMatchObject({ name: "start_thread", auth: "delegated_grant" })
  expect(f.work.context()).toHaveLength(2)
})

test("resolving a runtime request in T3 resumes monitoring without a separate voice turn", async () => {
  const f = fixture()
  await f.turn()
  f.live.blocker = "Enter the requested secret privately in T3 Code."
  f.live.blockerId = "child-a:request-1"
  await f.tick(); await f.tick()
  const update = f.work.context()[0]!.update!
  f.session.playback({ state: "finished", responseId: f.wakes()[0]!, certainty: "exact", playedMs: 2000, playedText: update })
  await f.tick()
  expect(f.wakes()).toHaveLength(1)
  f.live.blockerId = "child-b:request-2"
  await f.tick()
  expect(f.wakes()).toHaveLength(2)
  f.session.playback({ state: "finished", responseId: f.wakes()[1]!, certainty: "exact", playedMs: 2000, playedText: update })
  delete f.live.blocker
  delete f.live.blockerId
  await f.tick(); await f.tick(); await f.tick()
  expect(f.work.context()[0]).toMatchObject({ state: "answer_ready", update: answer })
  expect(f.wakes()).toHaveLength(3)
  expect(f.calls).toHaveLength(1)
})

test("an active sibling cannot hide a delegated child's private request", async () => {
  const make = Schema.decodeUnknownSync(Live.Thread)
  const parent = make({ id: "p", projectId: "repo", title: "work", createdAt: "", updatedAt: "", status: "completed", modelSelection: { instanceId: "c", model: "m" } })
  const lineage = { parentThreadId: "p", relationshipToParent: "subagent" }
  const running = { ...parent, lineage, id: "a", activeRunId: "run" }
  const blocked = { ...parent, lineage, id: "b", pendingRuntimeRequest: { id: "turn-item:secret-request:one", kind: "user_input", createdAt: "" } }
  const threads = new Map([parent, running, blocked].map(t => [t.id, t]))
  const read = inspect({ detail: () => Effect.succeed({ messages: [], runs: [], pending: [], plan: Option.none(), request: Option.none(), resolved: () => false }) },
    () => Effect.succeed(Option.some({ ...Live.empty, synced: true, threads })), () => Effect.succeed(false))
  expect(await read({ machine: "rig", id: "p" })).toMatchObject({ busy: true, blockerId: JSON.stringify(["b", blocked.pendingRuntimeRequest.id]), blocker: "Enter the requested secret privately in T3 Code." })
})

test("a continuation retains the first verified result when assessing the second", async () => {
  const f = fixture()
  await f.turn()
  f.decide({ state: "needs_followup", speech: "First migration passed." })
  await f.tick()
  await f.turn("pursue_work", { ...request, prompt: "Check rollback too" }, "Check rollback too")
  f.live.answer = "Second migration and rollback passed."
  f.decide({ state: "answer_ready", speech: answer })
  await f.tick()
  expect(f.evaluations.at(-1)).toBe("First migration passed.\nSecond migration and rollback passed.")
})

test("following an existing thread through updates and full playback never grants settlement", async () => {
  const f = fixture()
  const ref = { machine: "rig", threadId: "worker" }
  await f.turn("send_message", { ...ref, text: "Check migration status" })
  await f.turn("send_message", { ...ref, text: "Check rollback too" })
  f.decide({ state: "needs_followup", speech: "First migration passed." })
  await f.tick()
  f.decide({ state: "answer_ready", speech: answer })
  await f.tick(); await f.tick()
  f.session.playback({ state: "finished", responseId: f.wakes()[0]!, certainty: "exact", playedMs: 2000, playedText: answer })
  await f.tick()
  expect(f.work.context()[0]?.state).toBe("delivered")
  await f.turn("settle_thread", ref, "Settle it")
  expect(f.calls.map(c => c.name)).toEqual(["send_message", "send_message", "send_message"])
  expect(f.store.database.query("select count(*) n from work_step where action='settle_thread'").get()).toEqual({ n: 0 })
})

test("only an accepted launch on the exact machine and thread permits settlement", async () => {
  const f = fixture()
  await f.turn()
  const ref = { machine: "rig", threadId: "worker" }
  await f.turn("settle_thread", { ...ref, machine: "laptop" }, "Settle it on laptop")
  await f.turn("settle_thread", { ...ref, threadId: "other", settled: true }, "Settle the other one")
  expect(f.calls).toHaveLength(1)
  await f.turn("settle_thread", ref, "Settle it on rig")
  expect(f.calls[1]).toMatchObject({ name: "settle_thread", args: ref, auth: "user" })
})

test("a fresh item reusing an earlier launch cannot borrow its automatic settlement authority", async () => {
  const f = fixture()
  await f.turn()
  await f.turn("manage_work", { id: f.work.context()[0]!.id, action: "cancel" }, "Cancel that")
  await f.turn("send_message", { machine: "rig", threadId: "worker", text: "Check the new release" })
  await f.tick(); await f.tick()
  f.session.playback({ state: "finished", responseId: f.wakes()[0]!, certainty: "exact", playedMs: 2000, playedText: answer })
  await f.tick()
  expect(f.work.context()[0]?.state).toBe("delivered")
  expect(f.calls.map(c => c.name)).toEqual(["start_thread", "send_message"])
})
