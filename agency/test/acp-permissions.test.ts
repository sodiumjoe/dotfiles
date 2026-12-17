import assert from "node:assert/strict"
import test from "node:test"
import { randomUUID } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { createPermissionBroker, isJumpable, type EditorLocation } from "../src/acp/permissions.js"
import type { JsonObject } from "../src/agent/session-config.js"
import { liveHandlerFixture } from "./live-support.js"
import { until } from "./control-support.js"
import { writeDialogSetting } from "../src/hosts/dialog-setting.js"

const selected = (optionId: string): JsonObject => ({ outcome: { outcome: "selected", optionId } })
const frames = async (f: Awaited<ReturnType<typeof liveHandlerFixture>>) => (await f.providerRequests("codex-acp")) as JsonObject[]

test("multi-line shell titles reach clients unchanged", async t => {
  const f = await liveHandlerFixture(t), a = await f.connect()
  await a.request("initialize", { protocolVersion: 1 })
  const s = await a.request("session/new", { cwd: f.workspace, mcpServers: [] })
  const pending = a.request("session/prompt", { sessionId: s.sessionId!, prompt: [{ type: "text", text: "permission-multiline" }] })
  const request = await a.next("session/request_permission")
  assert.equal((request.params.toolCall as JsonObject).title, "python3 - <<'EOF'\n\tprint(1)\nEOF")
  a.respond(request.id, selected("allow-once"))
  assert.equal((await pending).stopReason, "end_turn")
  await f.verifyZeroSurvivors()
})

test("permission requested after the turn ends reaches clients without failing the session", async t => {
  const f = await liveHandlerFixture(t), a = await f.connect()
  await a.request("initialize", { protocolVersion: 1 })
  const s = await a.request("session/new", { cwd: f.workspace, mcpServers: [] })
  assert.equal((await a.request("session/prompt", { sessionId: s.sessionId!, prompt: [{ type: "text", text: "permission-after-turn" }] })).stopReason, "end_turn")
  const request = await a.next("session/request_permission")
  assert.equal((request.params.toolCall as JsonObject).toolCallId, "after-turn-tool")
  a.respond(request.id, selected("allow-once"))
  const decided = async () => (await frames(f)).filter(frame => frame.id === "after-turn").map(frame => frame.result)
  for (let attempt = 0; attempt < 200 && !(await decided()).length; attempt++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(await decided(), [selected("allow-once")])
  assert.equal((await a.request("session/prompt", { sessionId: s.sessionId!, prompt: [{ type: "text", text: "plain" }] })).stopReason, "end_turn")
  await f.verifyZeroSurvivors()
})

test("malformed permission requests are declined without failing the session", async t => {
  const f = await liveHandlerFixture(t), a = await f.connect()
  await a.request("initialize", { protocolVersion: 1 })
  const s = await a.request("session/new", { cwd: f.workspace, mcpServers: [] })
  assert.equal((await a.request("session/prompt", { sessionId: s.sessionId!, prompt: [{ type: "text", text: "permission-malformed" }] })).stopReason, "end_turn")
  assert.deepEqual((await frames(f)).filter(frame => (frame.result as JsonObject | undefined)?.outcome).map(frame => (frame.result as JsonObject).outcome), [{ outcome: "selected", optionId: "reject-once" }])
  const pending = a.request("session/prompt", { sessionId: s.sessionId!, prompt: [{ type: "text", text: "permission" }] })
  a.respond((await a.next("session/request_permission")).id, selected("allow-once"))
  assert.equal((await pending).stopReason, "end_turn")
  await f.verifyZeroSurvivors()
})

test("the roster shows pending approvals and attached editors for a live agent", async t => {
  const f = await liveHandlerFixture(t), a = await f.connect(), b = await f.connect()
  await a.request("initialize", { protocolVersion: 1 }); await b.request("initialize", { protocolVersion: 1 })
  const s = await a.request("session/new", { cwd: f.workspace, mcpServers: [] }), sessionId = String(s.sessionId)
  await b.request("session/load", { sessionId, cwd: f.workspace, mcpServers: [] })
  const live = async () => ((await a.request("agency/roster", {})).agents as JsonObject[]).find(row => row.agentId === sessionId.slice(7))!.live as JsonObject
  assert.deepEqual([(await live()).pendingApprovals, (await live()).editors], [0, 2])
  const pending = a.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "permission" }] })
  const request = await a.next("session/request_permission"); await b.next("session/request_permission")
  assert.equal((await live()).pendingApprovals, 1)
  a.respond(request.id, selected("allow-once"))
  assert.equal((await pending).stopReason, "end_turn")
  assert.equal((await live()).pendingApprovals, 0)
  await f.verifyZeroSurvivors()
})
test("only editors that declare child permissions count as prompt editors", async t => {
  const f = await liveHandlerFixture(t), a = await f.connect(), b = await f.connect()
  await a.request("initialize", { protocolVersion: 1, clientCapabilities: { _meta: { agency: "yes" } } })
  await b.request("initialize", { protocolVersion: 1, clientCapabilities: { _meta: { agency: { childPermissions: true } } } })
  const s = await a.request("session/new", { cwd: f.workspace, mcpServers: [] }), sessionId = String(s.sessionId)
  const live = async () => ((await a.request("agency/roster", {})).agents as JsonObject[]).find(row => row.agentId === sessionId.slice(7))!.live as JsonObject
  const counts = async () => { const row = await live(); return [row.editors, row.promptEditors] }
  assert.deepEqual(await counts(), [1, 0])
  await b.request("session/load", { sessionId, cwd: f.workspace, mcpServers: [] })
  assert.deepEqual(await counts(), [2, 1])
  await f.verifyZeroSurvivors()
})
test("messageAttached counts only prompt clients that declared message permissions", () => {
  const broker = createPermissionBroker({ respond: () => undefined })
  const target = { agentId: randomUUID(), handlerGeneration: randomUUID(), providerGeneration: randomUUID() }, other = { ...target, providerGeneration: randomUUID() }
  const client = (flags: { prompts?: boolean; messages?: boolean }) => ({ connectionId: randomUUID(), send: () => undefined, ...flags })
  for (const flags of [{}, { prompts: true }, { messages: true }, { prompts: true, messages: true }]) broker.attach(target, client(flags))
  broker.attach(other, client({ prompts: true, messages: true }))
  assert.deepEqual([broker.attached(target), broker.promptAttached(target), broker.messageAttached(target)], [4, 2, 1])
  assert.equal(broker.messageAttached(other), 1)
})
const eventually = async (check: () => Promise<boolean>): Promise<void> => { for (let attempt = 0; attempt < 100; attempt++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 20)) } assert.fail("condition not reached") }
const focusRow = async (peer: { request(method: string, params: JsonObject): Promise<JsonObject> }, sessionId: string) => ((await peer.request("agency/roster", {})).agents as JsonObject[]).find(row => row.agentId === sessionId.slice(7))!.live as JsonObject
const focusCount = (peer: Parameters<typeof focusRow>[0], sessionId: string, expected: number) => eventually(async () => (await focusRow(peer, sessionId)).focusedEditors === expected)

test("an editor's focused session counts in focusedEditors until it clears it or disconnects", async t => {
  const f = await liveHandlerFixture(t), a = await f.connect(), b = await f.connect()
  const init = await a.request("initialize", { protocolVersion: 1 }); await b.request("initialize", { protocolVersion: 1 })
  assert.equal((((init.agentCapabilities as JsonObject)._meta as JsonObject).agency as JsonObject).focus, true)
  const s = await a.request("session/new", { cwd: f.workspace, mcpServers: [] }), sessionId = String(s.sessionId)
  await b.request("session/load", { sessionId, cwd: f.workspace, mcpServers: [] })
  assert.equal((await focusRow(a, sessionId)).focusedEditors, 0)
  a.notify("agency/focus", { sessionIds: [sessionId] })
  await focusCount(a, sessionId, 1)
  assert.equal((await focusRow(a, sessionId)).editors, 2)
  b.notify("agency/focus", { sessionIds: [sessionId, "agency:00000000-0000-4000-8000-0000000000ff"] })
  await focusCount(a, sessionId, 2)
  a.notify("agency/focus", { sessionIds: [] })
  await focusCount(a, sessionId, 1)
  b.close()
  await focusCount(a, sessionId, 0)
  await f.verifyZeroSurvivors()
})
test("focus survives a reattach and counts a session focused before it was bound", async t => {
  const f = await liveHandlerFixture(t), a = await f.connect(), b = await f.connect()
  await a.request("initialize", { protocolVersion: 1 }); await b.request("initialize", { protocolVersion: 1 })
  const s = await a.request("session/new", { cwd: f.workspace, mcpServers: [] }), sessionId = String(s.sessionId)
  b.notify("agency/focus", { sessionIds: [sessionId] })
  await b.request("agency/roster", {})
  await b.request("session/load", { sessionId, cwd: f.workspace, mcpServers: [] })
  await focusCount(a, sessionId, 1)
  await b.request("session/load", { sessionId, cwd: f.workspace, mcpServers: [] })
  await focusCount(a, sessionId, 1)
  await f.verifyZeroSurvivors()
})
for (const dialogOnly of [false, true]) test("a Handler with dialogs" + (dialogOnly ? " and no attention notifier" : "") + " shows one for an unfocused session's request and its answer decides the request", async t => {
  const f = await liveHandlerFixture(t, { permissionDialogs: true, dialogOnly }), a = await f.connect()
  const lines = async (file: string) => (await readFile(join(f.root, file), "utf8").catch(() => "")).split("\n").filter(Boolean).map(line => JSON.parse(line))
  await writeDialogSetting(f.paths.persistentRoot, true)
  await a.request("initialize", { protocolVersion: 1 })
  const s = await a.request("session/new", { cwd: f.workspace, mcpServers: [] }), sessionId = String(s.sessionId)
  const pending = a.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "permission" }] })
  await a.next("session/request_permission")
  const shown = await until(async () => { const value = await lines("dialogs.jsonl"); return value.length ? value : undefined }, 15000)
  assert.equal(shown.length, 1)
  assert.equal(shown[0].title, "Agency · permission on this laptop")
  assert.deepEqual(shown[0].buttons, ["1  Allow", "2  Reject"])
  await writeFile(join(f.root, "dialog-answer-1"), "1", { mode: 0o600 })
  assert.equal((await pending).stopReason, "end_turn")
  assert.deepEqual((await frames(f)).filter(frame => (frame.result as JsonObject | undefined)?.outcome).map(frame => frame.result), [selected("allow-once")])
  assert.deepEqual((await f.events()).filter(event => String(event.type).startsWith("permission_dialog_")).map(event => event.type), ["permission_dialog_shown", "permission_dialog_answered"])
  assert.deepEqual(await lines("notifies.jsonl"), [])
  await f.verifyZeroSurvivors()
})
const viewsOf = async (peer: Parameters<typeof focusRow>[0], sessionId: string) => (await focusRow(peer, sessionId)).views
test("an editor's reported location appears in its agent's views and clears when it disconnects", async t => {
  const f = await liveHandlerFixture(t), a = await f.connect(), b = await f.connect()
  await a.request("initialize", { protocolVersion: 1 }); await b.request("initialize", { protocolVersion: 1 })
  const s = await a.request("session/new", { cwd: f.workspace, mcpServers: [] }), sessionId = String(s.sessionId)
  const tmux = { socket: "/tmp/tmux-501/default", pane: "%12", session: "main", window: 4 }
  a.notify("agency/focus", { sessionIds: [sessionId], location: { tmux, nvim: "/tmp/nvim.sock" } })
  await focusCount(b, sessionId, 1)
  assert.deepEqual(await viewsOf(b, sessionId), [{ tmux, nvim: "/tmp/nvim.sock", focused: true, jumpable: true }])
  a.notify("agency/focus", { sessionIds: [] })
  await focusCount(b, sessionId, 0)
  assert.deepEqual(await viewsOf(b, sessionId), [{ tmux, nvim: "/tmp/nvim.sock", focused: false, jumpable: true }])
  a.close()
  await eventually(async () => (await viewsOf(b, sessionId) as unknown[]).length === 0)
  await f.verifyZeroSurvivors()
})
test("a malformed location clears the stored one", async t => {
  const f = await liveHandlerFixture(t), a = await f.connect(), b = await f.connect()
  await a.request("initialize", { protocolVersion: 1 }); await b.request("initialize", { protocolVersion: 1 })
  const s = await a.request("session/new", { cwd: f.workspace, mcpServers: [] }), sessionId = String(s.sessionId)
  a.notify("agency/focus", { sessionIds: [sessionId], location: { tmux: null, nvim: "/tmp/nvim.sock" } })
  await focusCount(b, sessionId, 1)
  assert.equal((await viewsOf(b, sessionId) as unknown[]).length, 1)
  a.notify("agency/focus", { sessionIds: [], location: { tmux: { pane: 5 }, nvim: 1 } })
  await focusCount(b, sessionId, 0)
  assert.deepEqual(await viewsOf(b, sessionId), [])
  await f.verifyZeroSurvivors()
})
const tuple = () => ({ agentId: randomUUID(), handlerGeneration: randomUUID(), providerGeneration: randomUUID() })
const sorted = (agentIds: string[]) => [...agentIds].sort()
test("focusChanged reports agents entering and leaving focus", () => {
  const calls: string[][] = [], broker = createPermissionBroker({ respond: () => undefined, focusChanged: agentIds => calls.push(sorted(agentIds)) })
  const a = tuple(), b = tuple(), connectionId = randomUUID()
  broker.attach(a, { connectionId, send: () => undefined }); broker.attach(b, { connectionId, send: () => undefined })
  broker.focus(connectionId, [a.agentId])
  assert.deepEqual(broker.focusedAgents(), [a.agentId])
  broker.focus(connectionId, [b.agentId])
  assert.deepEqual(broker.focusedAgents(), [b.agentId])
  broker.detach(connectionId)
  assert.deepEqual(calls, [[a.agentId], sorted([a.agentId, b.agentId]), [b.agentId]])
  assert.deepEqual(broker.focusedAgents(), [])
})
test("a target detach of a focused agent reports it", () => {
  const calls: string[][] = [], broker = createPermissionBroker({ respond: () => undefined, focusChanged: agentIds => calls.push(sorted(agentIds)) })
  const focused = tuple(), other = tuple(), connectionId = randomUUID()
  broker.attach(focused, { connectionId, send: () => undefined }); broker.attach(other, { connectionId, send: () => undefined })
  broker.focus(connectionId, [focused.agentId])
  calls.length = 0
  broker.detach(connectionId, other)
  assert.deepEqual(calls, [])
  broker.detach(connectionId, focused)
  assert.deepEqual(calls, [[focused.agentId]])
  assert.deepEqual(broker.focusedAgents(), [])
})
test("views carry jumpable", () => {
  const broker = createPermissionBroker({ respond: () => undefined }), target = tuple()
  const cases: Array<[EditorLocation, boolean]> = [
    [{ tmux: { socket: "/tmp/tmux-501/default", pane: "%3", session: "main", window: 1 }, nvim: "/tmp/a.sock" }, true],
    [{ tmux: { socket: "/tmp/agency/entry-tmux.sock", pane: "%3", session: null, window: null }, nvim: "/tmp/b.sock" }, false],
    [{ tmux: null, nvim: "/tmp/c.sock" }, false],
  ]
  for (const [location] of cases) { const connectionId = randomUUID(); broker.attach(target, { connectionId, send: () => undefined }); broker.focus(connectionId, [], location) }
  assert.deepEqual(Object.fromEntries(broker.views(target).map(view => [view.nvim, view.jumpable])), Object.fromEntries(cases.map(([location, jumpable]) => [location.nvim, jumpable])))
  for (const [location, jumpable] of cases) assert.equal(isJumpable(location), jumpable)
})
test("the roster shows when a session was last focused and keeps it after focus clears", async t => {
  const f = await liveHandlerFixture(t), a = await f.connect(), b = await f.connect()
  await a.request("initialize", { protocolVersion: 1 }); await b.request("initialize", { protocolVersion: 1 })
  const s = await a.request("session/new", { cwd: f.workspace, mcpServers: [] }), sessionId = String(s.sessionId)
  const focusedAt = Date.now()
  a.notify("agency/focus", { sessionIds: [sessionId] })
  await focusCount(b, sessionId, 1)
  const shown = Date.parse(String((await focusRow(b, sessionId)).lastFocusedAt))
  assert.ok(shown >= focusedAt && shown <= Date.now(), String(shown))
  const clearedAt = Date.now()
  a.notify("agency/focus", { sessionIds: [] })
  await focusCount(b, sessionId, 0)
  const kept = (await focusRow(b, sessionId)).lastFocusedAt
  assert.equal(typeof kept, "string")
  assert.ok(Date.parse(String(kept)) >= clearedAt, String(kept))
  await f.verifyZeroSurvivors()
})