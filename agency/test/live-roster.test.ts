import assert from "node:assert/strict"
import test from "node:test"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAgentIndex } from "../src/agent/agent-index.js"
import { createRoster, parseRosterRow } from "../src/live/roster.js"
import { createLiveTable } from "../src/live/state.js"

test("a missing Codex rollout is looked for again only after its agent stops or when another agent is indexed", async t => {
  const root = await mkdtemp(join(tmpdir(), "agency-live-roster-")), homes = { codexHome: join(root, "codex"), claudeHome: join(root, "claude") }
  t.after(() => rm(root, { recursive: true, force: true }))
  const day = join(homes.codexHome, "sessions/2026/11/14"), index = createAgentIndex(join(root, "state")), roster = createRoster({ index, homes }), table = createLiveTable()
  await mkdir(day, { recursive: true })
  const rollout = (sessionId: string, text: string) => writeFile(join(day, "rollout-2026-11-14T10-00-00-" + sessionId + ".jsonl"), JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } }) + "\n")
  const indexed = (agentId: string, nativeSessionId: string) => index.ensure({ version: 1, agentId, backendId: "codex-acp", nativeSessionId, cwd: "/work", createdAt: "2026-11-14T00:00:00.000Z", origin: "new" })
  const titles = async () => Object.fromEntries((await roster.rows(table)).map(row => [row.agentId, row.title]))
  const first = randomUUID(), second = randomUUID()
  await indexed(first, "first-session")
  assert.deepEqual(await titles(), { [first]: null })
  await rollout("first-session", "late")
  assert.deepEqual(await titles(), { [first]: null })
  roster.changed("first-session")
  assert.deepEqual(await titles(), { [first]: "late" })
  await indexed(second, "second-session")
  await rollout("second-session", "second")
  assert.deepEqual(await titles(), { [first]: "late", [second]: "second" })
})
test("the roster shows titles, sorts by activity, and tolerates a missing session file", async t => {
  const root = await mkdtemp(join(tmpdir(), "agency-live-roster-")), homes = { codexHome: join(root, "codex"), claudeHome: join(root, "claude") }
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(homes.claudeHome, "projects", "-work")
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, "older.jsonl"), JSON.stringify({ type: "user", message: { role: "user", content: "older title" } }))
  await writeFile(join(dir, "newer.jsonl"), JSON.stringify({ type: "user", message: { role: "user", content: "newer title" } }))
  await utimes(join(dir, "older.jsonl"), new Date("2026-11-01"), new Date("2026-11-01"))
  const index = createAgentIndex(join(root, "state")), roster = createRoster({ index, homes })
  const base = { version: 1 as const, cwd: "/work", createdAt: "2026-11-14T00:00:00.000Z", origin: "new" as const }
  await index.ensure({ ...base, agentId: "11111111-1111-4111-8111-111111111111", backendId: "claude-agent-acp", nativeSessionId: "older" })
  await index.ensure({ ...base, agentId: "22222222-2222-4222-8222-222222222222", backendId: "claude-agent-acp", nativeSessionId: "newer" })
  await index.ensure({ ...base, agentId: "33333333-3333-4333-8333-333333333333", backendId: "codex-acp", nativeSessionId: "gone" })
  const rows = await roster.rows(createLiveTable())
  assert.deepEqual(rows.map(row => [row.title, row.backendId]), [["newer title", "claude-agent-acp"], ["older title", "claude-agent-acp"], [null, "codex-acp"]])
})

test("a remote row keeps attention counts and treats rows from older devboxes as zero", () => {
  const base = { agentId: "00000000-0000-4000-8000-000000000002", backendId: "codex-acp", cwd: "/w", createdAt: "2026-11-18T00:00:00.000Z", title: null, lastActivityAt: null }
  const live = { activity: "working", handlerGeneration: "00000000-0000-4000-8000-000000000001", providerGeneration: "00000000-0000-4000-8000-000000000003", model: null, mode: null }
  const current = parseRosterRow({ ...base, live: { ...live, pendingApprovals: 2, editors: 1 } }).live!
  const older = parseRosterRow({ ...base, live }).live!
  assert.deepEqual([current.pendingApprovals, current.editors, older.pendingApprovals, older.editors], [2, 1, 0, 0])
  for (const bad of [-1, 1.5, "1"]) assert.throws(() => parseRosterRow({ ...base, live: { ...live, pendingApprovals: bad } }), /INVALID_HOST_REPLY/)
})
test("parseRosterRow reads focusedEditors as a count that defaults to zero", () => {
  const base = { agentId: "00000000-0000-4000-8000-000000000001", backendId: "codex-acp", cwd: "/tmp", createdAt: "2026-01-01T00:00:00.000Z", title: null, lastActivityAt: null }
  const live = { activity: "idle", handlerGeneration: "00000000-0000-4000-8000-000000000002", providerGeneration: "00000000-0000-4000-8000-000000000003", model: null, mode: null }
  assert.equal(parseRosterRow({ ...base, live }).live!.focusedEditors, 0)
  assert.equal(parseRosterRow({ ...base, live: { ...live, focusedEditors: 2 } }).live!.focusedEditors, 2)
  assert.throws(() => parseRosterRow({ ...base, live: { ...live, focusedEditors: -1 } }), /INVALID_HOST_REPLY/)
})
test("a row without views parses with an empty list and keeps only valid views", () => {
  const base = { agentId: "00000000-0000-4000-8000-000000000001", backendId: "codex-acp", cwd: "/tmp", createdAt: "2026-01-01T00:00:00.000Z", title: null, lastActivityAt: null }
  const live = { activity: "idle", handlerGeneration: "00000000-0000-4000-8000-000000000002", providerGeneration: "00000000-0000-4000-8000-000000000003", model: null, mode: null }
  assert.deepEqual(parseRosterRow({ ...base, live }).live!.views, [])
  const views = [{ nvim: "/x", tmux: null, focused: false }, { bad: true }, { nvim: "/y", tmux: { socket: "/s", pane: "12", session: null, window: null }, focused: true }]
  assert.deepEqual(parseRosterRow({ ...base, live: { ...live, views } }).live!.views, [{ nvim: "/x", tmux: null, focused: false, jumpable: false }])
  const unsafe = [{ nvim: "/x/../etc/y", tmux: null, focused: false }, { nvim: "/x\ny", tmux: null, focused: false }, { nvim: "/x", tmux: { socket: "/s/../t", pane: "%1", session: null, window: null }, focused: false }]
  assert.deepEqual(parseRosterRow({ ...base, live: { ...live, views: unsafe } }).live!.views, [])
})
const rowBase = { agentId: "00000000-0000-4000-8000-000000000001", backendId: "codex-acp", cwd: "/tmp", createdAt: "2026-01-01T00:00:00.000Z", title: null, lastActivityAt: null }
const liveBase = { activity: "idle", handlerGeneration: "00000000-0000-4000-8000-000000000002", providerGeneration: "00000000-0000-4000-8000-000000000003", model: null, mode: null }
test("a devbox row without lastFocusedAt parses as null", () => {
  assert.equal(parseRosterRow({ ...rowBase, live: liveBase }).live!.lastFocusedAt, null)
  assert.equal(parseRosterRow({ ...rowBase, live: { ...liveBase, lastFocusedAt: "2026-12-16T10:00:00.000Z" } }).live!.lastFocusedAt, "2026-12-16T10:00:00.000Z")
})
test("a malformed lastFocusedAt parses as null", () => {
  for (const bad of [null, 5, "", "not a time", "Tue Dec 16 2026 10:00:00 GMT+0000 (Coordinated Universal Time)"]) assert.equal(parseRosterRow({ ...rowBase, live: { ...liveBase, lastFocusedAt: bad } }).live!.lastFocusedAt, null, String(bad))
})
test("a devbox row without project parses as null", () => {
  assert.equal(parseRosterRow({ ...rowBase, live: null }).project, null)
  assert.equal(parseRosterRow({ ...rowBase, live: liveBase }).project, null)
  assert.equal(parseRosterRow({ ...rowBase, project: "dotfiles", live: null }).project, "dotfiles")
  assert.equal(parseRosterRow({ ...rowBase, project: "dotfiles", live: liveBase }).project, "dotfiles")
})
test("a devbox row with an invalid project parses as null", () => {
  for (const bad of [null, 5, "", "Bad", "-x", "a".repeat(65)]) assert.equal(parseRosterRow({ ...rowBase, project: bad, live: liveBase }).project, null, String(bad))
})
test("parseViews derives jumpable from the location and ignores a sent value", () => {
  const tmux = { socket: "/private/tmp/tmux-501/default", pane: "%3", session: "main", window: 0 }
  const views = [{ nvim: "/a", tmux, focused: true, jumpable: false }, { nvim: "/b", tmux: null, focused: false, jumpable: true }, { nvim: "/c", tmux: { ...tmux, socket: "/tmp/agency/entry-tmux.sock" }, focused: false }]
  assert.deepEqual(parseRosterRow({ ...rowBase, live: { ...liveBase, views } }).live!.views.map(view => [view.nvim, view.jumpable]), [["/a", true], ["/b", false], ["/c", false]])
})