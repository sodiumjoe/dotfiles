import assert from "node:assert/strict"
import test from "node:test"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readDialogSetting, writeDialogSetting } from "../src/hosts/dialog-setting.js"
import { permissionKey, type PermissionOffer, type PermissionReceipt, type PermissionRef } from "../src/agent/permission-types.js"
import type { JsonObject } from "../src/agent/session-config.js"
import type { DrawnLink } from "../src/delegation/coordinator.js"
import type { AttentionHost } from "../src/hosts/attention.js"
import type { DialogContent, DialogHandle } from "../src/hosts/permission-dialog.js"
import { createDialogController } from "../src/hosts/permission-dialogs.js"
import type { Approvals, ApprovalHost } from "../src/hosts/remote-requests.js"
import { RequestError } from "../src/live/errors.js"
import { parseRosterRow, type RosterRow } from "../src/live/roster.js"

const laptop = "a".repeat(64), devbox = "b".repeat(64)
const handlerGeneration = "00000000-0000-4000-8000-000000000001", providerGeneration = "00000000-0000-4000-8000-000000000002"
const X = "10000000-0000-4000-8000-000000000000", Y = "20000000-0000-4000-8000-000000000000", Z = "30000000-0000-4000-8000-000000000000"
const permission = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0")
const planExit: JsonObject[] = [
  { optionId: "exit-plan-clear-auto", name: "Yes, clear context and use auto mode", kind: "allow_always" },
  { optionId: "exit-plan-bypass", name: "Yes, and bypass permissions", kind: "allow_always" },
  { optionId: "exit-plan-default", name: "Yes, manually approve edits", kind: "allow_once" },
  { optionId: "reject", name: "No, keep planning", kind: "reject_once" },
]
const titles: Record<string, string> = { [X]: "Investigate jest", [Y]: "Fix tests", [Z]: "Write docs" }

function offer(hostId: string, agentId: string, n: number, options = planExit): PermissionOffer {
  return { ref: { hostId, target: { agentId, handlerGeneration, providerGeneration }, permissionId: permission(n), revision: n }, title: "Bash", subject: { rawInput: { command: "ls" } }, options, originCwd: "/w", toolCallId: "tool-" + n }
}
function row(agentId: string, pendingApprovals: number, focusedEditors = 0): RosterRow {
  return { agentId, backendId: "claude-agent-acp", cwd: "/w", createdAt: "2026-12-14T00:00:00.000Z", title: titles[agentId] ?? null, lastActivityAt: null,
    live: { activity: "working", handlerGeneration, providerGeneration, model: null, mode: null, pendingApprovals, editors: 0, promptEditors: 0, focusedEditors, views: [], lastFocusedAt: null } }
}

type Shown = { content: DialogContent; closed: number; settle(value: number | null): void; fail(error: Error): void }
const flush = () => new Promise(resolve => setImmediate(resolve))

function harness() {
  const state = {
    clock: 0,
    enabled: true,
    hosts: [{ hostId: devbox, label: "agency-pool-2", agents: [] }] as AttentionHost[],
    replies: new Map<string, PermissionOffer[] | "unavailable" | "offline">(),
    drawn: new Map<string, DrawnLink[]>(),
    receipts: new Map<string, PermissionReceipt[]>(),
    showFails: 0,
    logFails: false,
    stall: false,
    decideResult: (_ref: PermissionRef, _optionId: string): Promise<unknown> => Promise.resolve({ state: "permission", receipt: { state: "applied" } }),
  }
  const shows: Shown[] = [], notifies: string[] = [], decides: Array<[string, string]> = [], logs: Array<{ type: string } & Record<string, unknown>> = []
  let fetches = 0
  const controller = createDialogController({
    rows: () => state.hosts,
    localHostId: laptop,
    approvals: async (): Promise<Approvals> => {
      fetches++
      if (state.stall) return new Promise<Approvals>(() => {})
      const hosts: ApprovalHost[] = [...state.replies].map(([hostId, reply]) => reply === "unavailable" ? { hostId, state: "unavailable", code: "UNAVAILABLE", message: "host did not answer in time" } : reply === "offline" ? { hostId, state: "unavailable", code: "OFFLINE", message: "host is offline" } : { hostId, state: "available", value: { hostId, handlerGeneration, throughSeq: 0, pending: reply, receipts: state.receipts.get(hostId) ?? [] } })
      return { state: "permissions", hosts, pending: hosts.flatMap(host => host.state === "available" ? host.value.pending : []) }
    },
    decide: (ref, optionId) => { decides.push([permissionKey(ref), optionId]); return state.decideResult(ref, optionId) },
    drawnIn: ref => state.drawn.get(permissionKey(ref)) ?? [],
    show: (content): DialogHandle => {
      if (state.showFails > 0) { state.showFails--; throw new Error("show failed") }
      let settle!: (value: number | null) => void, fail!: (error: Error) => void
      const result = new Promise<number | null>((resolve, reject) => { settle = resolve; fail = reject })
      const shown: Shown = { content, closed: 0, settle, fail }
      shows.push(shown)
      return { result, close() { shown.closed++ } }
    },
    notify: (title, message) => { notifies.push(title + ": " + message) },
    enabled: async () => state.enabled,
    now: () => state.clock,
    log: event => { logs.push(event); if (state.logFails) throw new Error("log failed") },
  })
  const agents = (hostId: string, ...rows: RosterRow[]) => { state.hosts.find(host => host.hostId === hostId)!.agents = rows }
  const reply = (hostId: string, value: PermissionOffer[] | "unavailable" | "offline") => { state.replies.set(hostId, value) }
  const tick = async () => { const result = await controller.tick(); await flush(); return result }
  const settle = async (shown: Shown, value: number | null) => { shown.settle(value); await flush() }
  return { state, controller, shows, notifies, decides, logs, agents, reply, tick, settle, fetches: () => fetches }
}

test("an unfocused request gets a dialog and 1 decides the first option in kind order", async () => {
  const h = harness(), request = offer(devbox, X, 1)
  h.agents(devbox, row(X, 1)); h.reply(devbox, [request])
  await h.tick()
  assert.equal(h.shows.length, 1)
  assert.deepEqual(h.shows[0]!.content, { title: "Agency · Investigate jest on agency-pool-2", body: "Bash\n\nls\n\n/w", buttons: ["1  Yes, manually approve edits", "2  Yes, clear context and use auto mode", "3  Yes, and bypass permissions", "4  No, keep planning"] })
  await h.settle(h.shows[0]!, 1)
  assert.deepEqual(h.decides, [[permissionKey(request.ref), "exit-plan-default"]])
  assert.deepEqual(h.notifies, [])
})

test("a focused request gets no dialog", async () => {
  const h = harness()
  h.agents(devbox, row(X, 1, 1)); h.reply(devbox, [offer(devbox, X, 1)])
  await h.tick()
  assert.equal(h.shows.length, 0)
  assert.equal(h.fetches(), 0)
})

test("a child whose parent is focused gets no dialog", async () => {
  const h = harness(), request = offer(devbox, X, 1)
  h.state.hosts.push({ hostId: laptop, label: "this laptop", agents: [row(Y, 0, 1)] })
  h.agents(devbox, row(X, 1)); h.reply(devbox, [request]); h.reply(laptop, [])
  h.state.drawn.set(permissionKey(request.ref), [{ parent: { hostId: laptop, agentId: Y }, kind: "child" }])
  await h.tick()
  assert.equal(h.shows.length, 0)
  h.agents(laptop, row(Y, 0, 0))
  await h.tick()
  assert.equal(h.shows[0]!.content.title, "Agency · child Investigate jest of Fix tests on agency-pool-2")
})

test("a message receiver's dialog names the sender", async () => {
  const h = harness(), request = offer(devbox, X, 1), unnamed = "40000000-0000-4000-8000-000000000000"
  h.state.hosts.push({ hostId: laptop, label: "this laptop", agents: [row(Y, 0)] })
  h.agents(devbox, row(X, 1)); h.reply(devbox, [request]); h.reply(laptop, [])
  h.state.drawn.set(permissionKey(request.ref), [{ parent: { hostId: laptop, agentId: Y }, kind: "message" }])
  await h.tick()
  assert.equal(h.shows[0]!.content.title, "Agency · Investigate jest (message from Fix tests) on agency-pool-2")
  await h.settle(h.shows[0]!, null)
  const next = offer(devbox, X, 2)
  h.reply(devbox, [request, next]); h.state.drawn.set(permissionKey(next.ref), [{ parent: { hostId: laptop, agentId: unnamed }, kind: "message" }])
  h.controller.changed(devbox); await flush()
  assert.equal(h.shows[1]!.content.title, "Agency · Investigate jest (message from Agent 40000000) on agency-pool-2")
})

test("a row from an older devbox without focusedEditors gets a dialog", async () => {
  const h = harness()
  const old = parseRosterRow(JSON.parse(JSON.stringify({ agentId: X, backendId: "claude-agent-acp", cwd: "/w", createdAt: "2026-12-14T00:00:00.000Z", title: null, lastActivityAt: null,
    live: { activity: "working", handlerGeneration, providerGeneration, model: null, mode: null, pendingApprovals: 1, editors: 1, promptEditors: 1 } })))
  h.agents(devbox, old); h.reply(devbox, [offer(devbox, X, 1)])
  await h.tick()
  assert.equal(h.shows.length, 1)
  assert.equal(h.shows[0]!.content.title, "Agency · Agent 10000000 on agency-pool-2")
})

test("answering elsewhere closes the open dialog", async () => {
  const h = harness()
  h.agents(devbox, row(X, 1)); h.reply(devbox, [offer(devbox, X, 1)])
  await h.tick()
  h.reply(devbox, [])
  h.controller.changed(devbox); await flush()
  assert.equal(h.fetches(), 2)
  assert.equal(h.shows[0]!.closed, 1)
  assert.equal(h.shows.length, 1)
})

test("a host change refetches and replaces a dialog whose request was answered and replaced", async () => {
  const h = harness(), replaced = offer(devbox, X, 2)
  h.agents(devbox, row(X, 1)); h.reply(devbox, [offer(devbox, X, 1)])
  await h.tick()
  h.reply(devbox, [replaced])
  h.controller.changed(devbox); await flush()
  assert.equal(h.shows[0]!.closed, 1)
  assert.equal(h.shows.length, 2)
  await h.settle(h.shows[0]!, 1)
  assert.deepEqual(h.decides, [])
  await h.settle(h.shows[1]!, 1)
  assert.deepEqual(h.decides, [[permissionKey(replaced.ref), "exit-plan-default"]])
})

test("focus-steal hold keeps a focused session dialog-free while another dialog is up", async () => {
  const h = harness()
  h.state.hosts.push({ hostId: laptop, label: "this laptop", agents: [row(Y, 1, 1)] })
  h.agents(devbox, row(X, 1)); h.reply(devbox, [offer(devbox, X, 1)]); h.reply(laptop, [offer(laptop, Y, 2)])
  await h.tick()
  assert.deepEqual(h.shows.map(shown => shown.content.title), ["Agency · Investigate jest on agency-pool-2"])
  h.agents(laptop, row(Y, 1, 0))
  await h.tick()
  await h.settle(h.shows[0]!, 1)
  h.state.clock = 1499
  await h.tick()
  assert.equal(h.shows.length, 1)
  h.state.clock = 1500
  await h.tick()
  assert.deepEqual(h.shows.map(shown => shown.content.title), ["Agency · Investigate jest on agency-pool-2", "Agency · Fix tests on this laptop"])
})

test("returning to the session closes its dialog during the hold", async () => {
  const h = harness()
  h.agents(devbox, row(X, 1), row(Y, 1, 1)); h.reply(devbox, [offer(devbox, X, 1), offer(devbox, Y, 2)])
  await h.tick()
  h.agents(devbox, row(X, 1, 1), row(Y, 1, 0))
  await h.tick()
  assert.equal(h.shows[0]!.closed, 1)
  assert.equal(h.shows.length, 1)
})

function focusAfterOpen(yHost: string) {
  const h = harness()
  if (yHost === laptop) h.state.hosts.push({ hostId: laptop, label: "this laptop", agents: [] })
  h.agents(devbox, row(X, 1)); h.reply(devbox, [offer(devbox, X, 1)]); h.reply(laptop, [])
  return h
}
async function stealFocus(h: ReturnType<typeof harness>, yHost: string, focusedAtClose = 0) {
  await h.tick()
  assert.equal(h.shows.length, 1)
  const others = yHost === devbox ? [row(X, 1)] : []
  h.agents(yHost, ...others, row(Y, 0, 1))
  await h.tick()
  h.agents(yHost, ...others, row(Y, 1, 1)); h.reply(yHost, yHost === devbox ? [offer(devbox, X, 1), offer(devbox, Y, 2)] : [offer(laptop, Y, 2)])
  await h.tick()
  h.agents(yHost, ...others, row(Y, 1, focusedAtClose))
  await h.tick()
  assert.equal(h.shows.length, 1)
  h.reply(devbox, yHost === devbox ? [offer(devbox, Y, 2)] : [])
  h.agents(devbox, ...(yHost === devbox ? [row(X, 0), row(Y, 1, focusedAtClose)] : [row(X, 0)]))
  await h.settle(h.shows[0]!, 1)
}

test("an agent focused only after a dialog opened is held when that dialog closes", async () => {
  const h = focusAfterOpen(laptop)
  await stealFocus(h, laptop)
  h.state.clock = 1000
  await h.tick()
  assert.equal(h.shows.length, 1)
  h.state.clock = 1500
  await h.tick()
  assert.deepEqual(h.shows.map(shown => shown.content.title), ["Agency · Investigate jest on agency-pool-2", "Agency · Fix tests on this laptop"])
})

test("a remote agent stays held for 5000 ms after the dialog closes", async () => {
  const h = focusAfterOpen(devbox)
  await stealFocus(h, devbox)
  h.state.clock = 4999
  await h.tick()
  assert.equal(h.shows.length, 1)
  h.state.clock = 5000
  await h.tick()
  assert.deepEqual(h.shows.map(shown => shown.content.title), ["Agency · Investigate jest on agency-pool-2", "Agency · Fix tests on agency-pool-2"])
})

test("a stale unfocused report after the dialog closes does not end a remote agent's hold", async () => {
  const h = focusAfterOpen(devbox)
  await stealFocus(h, devbox, 1)
  h.state.clock = 300
  h.agents(devbox, row(X, 0), row(Y, 1, 0))
  h.controller.changed(devbox); await flush()
  assert.equal(h.shows.length, 1)
  for (const clock of [1000, 2000]) { h.state.clock = clock; await h.tick(); assert.equal(h.shows.length, 1) }
  h.state.clock = 3000
  h.agents(devbox, row(X, 0), row(Y, 1, 1))
  h.controller.changed(devbox); await flush()
  h.state.clock = 10000
  await h.tick()
  assert.equal(h.shows.length, 1)
})

test("a remote agent that stays unfocused after a stale report gets its dialog at 5000 ms, not before", async () => {
  const h = focusAfterOpen(devbox)
  await stealFocus(h, devbox, 1)
  h.state.clock = 300
  h.agents(devbox, row(X, 0), row(Y, 1, 0))
  h.controller.changed(devbox); await flush()
  h.state.clock = 4999
  await h.tick()
  assert.equal(h.shows.length, 1)
  h.state.clock = 5000
  await h.tick()
  assert.deepEqual(h.shows.map(shown => shown.content.title), ["Agency · Investigate jest on agency-pool-2", "Agency · Fix tests on agency-pool-2"])
})

test("a remote agent that regains focus after the dialog closes never gets a dialog", async () => {
  const h = focusAfterOpen(devbox)
  await stealFocus(h, devbox)
  h.state.clock = 2000
  await h.tick()
  assert.equal(h.shows.length, 1)
  h.agents(devbox, row(X, 0), row(Y, 1, 1))
  h.controller.changed(devbox); await flush()
  assert.equal(h.shows.length, 1)
  h.state.clock = 10000
  await h.tick()
  assert.equal(h.shows.length, 1)
})

test("a fetch that never settles does not stop a dialog from closing when its session becomes focused", async () => {
  const h = harness()
  h.agents(devbox, row(X, 1)); h.reply(devbox, [offer(devbox, X, 1)])
  await h.tick()
  h.state.stall = true
  h.controller.changed(devbox); await flush()
  assert.equal(h.fetches(), 2)
  h.agents(devbox, row(X, 1, 1))
  void h.controller.tick(); await flush()
  assert.equal(h.shows[0]!.closed, 1)
  assert.deepEqual(h.logs.at(-1), { type: "permission_dialog_closed", hostId: devbox, agentId: X, reason: "focused" })
})

test("a session focused when a fetch starts has its dialog closed before the fetch settles", async () => {
  const h = harness()
  h.agents(devbox, row(X, 1)); h.reply(devbox, [offer(devbox, X, 1)])
  await h.tick()
  h.state.stall = true
  h.agents(devbox, row(X, 1, 1), row(Y, 1)); h.reply(devbox, [offer(devbox, X, 1), offer(devbox, Y, 2)])
  void h.controller.tick(); await flush()
  assert.equal(h.fetches(), 2)
  assert.equal(h.shows[0]!.closed, 1)
  assert.equal(h.shows.length, 1)
})

test("two pending requests are shown one at a time, oldest first", async () => {
  const h = harness(), older = offer(devbox, X, 1)
  let n = 2
  while (permissionKey(offer(devbox, Y, n).ref) > permissionKey(older.ref)) n++
  const newer = offer(devbox, Y, n)
  h.agents(devbox, row(Z, 1)); h.reply(devbox, [offer(devbox, Z, 99)])
  await h.tick()
  h.state.clock = 1
  h.agents(devbox, row(Z, 1), row(X, 1)); h.reply(devbox, [offer(devbox, Z, 99), older])
  await h.tick()
  h.state.clock = 2
  h.agents(devbox, row(Z, 1), row(X, 1), row(Y, 1)); h.reply(devbox, [offer(devbox, Z, 99), older, newer])
  await h.tick()
  assert.equal(h.shows.length, 1)
  await h.settle(h.shows[0]!, null)
  await h.tick()
  assert.equal(h.shows.length, 2)
  await h.settle(h.shows[1]!, null)
  await h.tick()
  assert.deepEqual(h.shows.map(shown => shown.content.title), ["Agency · Write docs on agency-pool-2", "Agency · Investigate jest on agency-pool-2", "Agency · Fix tests on agency-pool-2"])
})

test("Escape snoozes a request for two minutes, and the next one shows", async () => {
  const h = harness()
  h.agents(devbox, row(X, 1)); h.reply(devbox, [offer(devbox, X, 1)])
  await h.tick()
  h.agents(devbox, row(X, 1), row(Y, 1)); h.reply(devbox, [offer(devbox, X, 1), offer(devbox, Y, 2)])
  await h.tick()
  await h.settle(h.shows[0]!, null)
  await h.tick()
  assert.equal(h.shows.length, 2)
  assert.equal(h.shows[1]!.content.title, "Agency · Fix tests on agency-pool-2")
  await h.settle(h.shows[1]!, null)
  h.controller.changed(devbox); await flush()
  await h.tick()
  assert.equal(h.shows.length, 2)
  h.state.clock = 119999
  await h.tick()
  assert.equal(h.shows.length, 2)
  h.state.clock = 120000
  await h.tick()
  assert.equal(h.shows.length, 3)
  assert.equal(h.shows[2]!.content.title, h.shows[0]!.content.title)
  await h.settle(h.shows[2]!, null)
  await h.tick()
  assert.equal(h.shows.length, 4)
  assert.equal(h.shows[3]!.content.title, "Agency · Fix tests on agency-pool-2")
  assert.deepEqual(h.decides, [])
})

test("a lost decision is logged without a notification and is not shown again", async () => {
  const h = harness()
  h.state.decideResult = ref => Promise.reject(ref.permissionId === permission(1) ? new RequestError("UNAVAILABLE", "host agency-pool-2 did not answer in time") : new RequestError("FAILED", "the provider refused the request"))
  h.agents(devbox, row(X, 1)); h.reply(devbox, [offer(devbox, X, 1)])
  await h.tick()
  await h.settle(h.shows[0]!, 1)
  assert.deepEqual(h.notifies, [])
  assert.deepEqual(h.logs.at(-1), { type: "permission_dialog_outcome_unknown", hostId: devbox, agentId: X, optionId: "exit-plan-default", reason: "UNAVAILABLE" })
  h.controller.changed(devbox); await flush()
  await h.tick()
  assert.equal(h.shows.length, 1)
})

test("a definite decide failure shows the request's dialog again", async () => {
  const h = harness()
  h.state.decideResult = () => Promise.reject(new Error("the provider refused the request"))
  h.agents(devbox, row(X, 1)); h.reply(devbox, [offer(devbox, X, 1)])
  await h.tick()
  await h.settle(h.shows[0]!, 1)
  assert.deepEqual(h.notifies, [])
  assert.deepEqual(h.logs.filter(log => log.type === "permission_dialog_decide_failed"), [{ type: "permission_dialog_decide_failed", hostId: devbox, agentId: X, optionId: "exit-plan-default", message: "the provider refused the request" }])
  await h.tick()
  assert.equal(h.shows.length, 2)
  assert.equal(h.logs.filter(log => log.type === "permission_dialog_decide_failed").length, 1)
})

for (const state of ["uncertain", "claimed"]) test("a receipt in state " + state + " is logged as an unknown outcome without a notification", async () => {
  const h = harness()
  h.state.decideResult = async () => ({ state: "permission", receipt: { commandId: permission(7), state } })
  h.agents(devbox, row(X, 1)); h.reply(devbox, [offer(devbox, X, 1)])
  await h.tick()
  await h.settle(h.shows[0]!, 2)
  assert.deepEqual(h.decides.map(([, optionId]) => optionId), ["exit-plan-clear-auto"])
  assert.deepEqual(h.notifies, [])
  assert.deepEqual(h.logs.at(-1), { type: "permission_dialog_outcome_unknown", hostId: devbox, agentId: X, optionId: "exit-plan-clear-auto", reason: state })
})

test("a host that misses one reply keeps its dialog and its dismissed requests", async () => {
  const h = harness()
  h.agents(devbox, row(X, 1)); h.reply(devbox, [offer(devbox, X, 1)])
  await h.tick()
  h.agents(devbox, row(X, 1), row(Y, 1)); h.reply(devbox, [offer(devbox, X, 1), offer(devbox, Y, 2)])
  await h.tick()
  await h.settle(h.shows[0]!, null)
  await h.tick()
  assert.equal(h.shows.length, 2)
  h.reply(devbox, "unavailable")
  h.controller.changed(devbox); await flush()
  assert.equal(h.shows[1]!.closed, 0)
  h.reply(devbox, [offer(devbox, X, 1), offer(devbox, Y, 2)])
  h.controller.changed(devbox); await flush()
  assert.equal(h.shows[1]!.closed, 0)
  await h.settle(h.shows[1]!, null)
  await h.tick()
  assert.equal(h.fetches(), 6)
  assert.equal(h.shows.length, 2)
})

test("a host that goes offline closes its dialog", async () => {
  const h = harness()
  h.agents(devbox, row(X, 1)); h.reply(devbox, [offer(devbox, X, 1)])
  await h.tick()
  assert.equal(h.shows.length, 1)
  h.reply(devbox, "offline")
  h.controller.changed(devbox); await flush()
  assert.equal(h.shows[0]!.closed, 1)
  await h.settle(h.shows[0]!, 1)
  assert.deepEqual(h.decides, [])
})

test("a request waiting behind an open dialog is not announced and shows when the dialog closes", async () => {
  const h = harness()
  h.agents(devbox, row(X, 1)); h.reply(devbox, [offer(devbox, X, 1)])
  await h.tick()
  h.agents(devbox, row(X, 1), row(Y, 1)); h.reply(devbox, [offer(devbox, X, 1), offer(devbox, Y, 2)])
  await h.tick()
  for (const clock of [59999, 60000, 90000, 600000]) { h.state.clock = clock; await h.tick() }
  assert.deepEqual(h.notifies, [])
  assert.equal(h.shows.length, 1)
  await h.settle(h.shows[0]!, null)
  await h.tick()
  assert.deepEqual(h.shows.map(shown => shown.content.title), ["Agency · Investigate jest on agency-pool-2", "Agency · Fix tests on agency-pool-2"])
  assert.deepEqual(h.notifies, [])
})

test("tick resolves to whether dialogs are on", async () => {
  const h = harness()
  assert.equal(await h.tick(), true)
  h.state.enabled = false
  assert.equal(await h.tick(), false)
})

test("a dialog failure falls back to a notification and the queue moves on", async () => {
  const h = harness()
  h.agents(devbox, row(X, 1)); h.reply(devbox, [offer(devbox, X, 1)])
  await h.tick()
  h.agents(devbox, row(X, 1), row(Y, 1)); h.reply(devbox, [offer(devbox, X, 1), offer(devbox, Y, 2)])
  await h.tick()
  h.shows[0]!.fail(new Error("osascript failed: boom")); await flush()
  assert.deepEqual(h.notifies, ["Agency: Investigate jest on agency-pool-2 needs approval"])
  assert.deepEqual(h.logs.map(event => event.type), ["permission_dialog_shown", "permission_dialog_failed"])
  await h.tick()
  assert.equal(h.shows.length, 2)
  assert.equal(h.shows[1]!.content.title, "Agency · Fix tests on agency-pool-2")
  assert.equal(h.notifies.length, 1)
})

test("a log that throws on a dialog failure leaves no unhandled rejection", async t => {
  const h = harness(), unhandled: unknown[] = [], listener = (reason: unknown) => { unhandled.push(reason) }
  process.on("unhandledRejection", listener)
  t.after(() => { process.off("unhandledRejection", listener) })
  h.agents(devbox, row(X, 1)); h.reply(devbox, [offer(devbox, X, 1)])
  await h.tick()
  h.state.logFails = true
  h.shows[0]!.fail(new Error("osascript failed: boom")); await flush(); await flush()
  assert.deepEqual(unhandled, [])
  assert.deepEqual(h.notifies, ["Agency: Investigate jest on agency-pool-2 needs approval"])
  assert.deepEqual(h.logs, [{ type: "permission_dialog_shown", hostId: devbox, agentId: X, options: 4 }, { type: "permission_dialog_failed", hostId: devbox, agentId: X, message: "osascript failed: boom" }])
})

test("an error whose message can't be read is still logged without an unhandled rejection", async t => {
  const h = harness(), unhandled: unknown[] = [], listener = (reason: unknown) => { unhandled.push(reason) }
  process.on("unhandledRejection", listener)
  t.after(() => { process.off("unhandledRejection", listener) })
  const unreadable = (): Error => { const error = new Error("hidden"); Object.defineProperty(error, "message", { get() { throw error } }); return error }
  h.agents(devbox, row(X, 1)); h.reply(devbox, [offer(devbox, X, 1)])
  await h.tick()
  h.shows[0]!.fail(unreadable()); await flush(); await flush()
  assert.deepEqual(h.logs.at(-1), { type: "permission_dialog_failed", hostId: devbox, agentId: X, message: "unreadable error" })
  assert.deepEqual(h.notifies, ["Agency: Investigate jest on agency-pool-2 needs approval"])
  h.state.decideResult = () => Promise.reject(unreadable())
  h.agents(devbox, row(X, 1), row(Y, 1)); h.reply(devbox, [offer(devbox, X, 1), offer(devbox, Y, 2)])
  await h.tick()
  await h.settle(h.shows[1]!, 1); await flush()
  assert.deepEqual(h.notifies, ["Agency: Investigate jest on agency-pool-2 needs approval"])
  assert.deepEqual(h.logs.at(-1), { type: "permission_dialog_decide_failed", hostId: devbox, agentId: Y, optionId: "exit-plan-default", message: "unreadable error" })
  assert.deepEqual(unhandled, [])
})

test("a show that throws for one request lets the next request's dialog show", async () => {
  const h = harness()
  h.state.showFails = 1; h.state.logFails = true
  h.agents(devbox, row(X, 1)); h.reply(devbox, [offer(devbox, X, 1)])
  assert.equal(await h.tick(), true)
  assert.deepEqual(h.notifies, ["Agency: Investigate jest on agency-pool-2 needs approval"])
  h.agents(devbox, row(X, 1), row(Y, 1)); h.reply(devbox, [offer(devbox, X, 1), offer(devbox, Y, 2)])
  assert.equal(await h.tick(), true)
  assert.deepEqual(h.shows.map(shown => shown.content.title), ["Agency · Fix tests on agency-pool-2"])
})

test("close() closes the open dialog and later ticks show nothing", async () => {
  const h = harness()
  h.agents(devbox, row(X, 1)); h.reply(devbox, [offer(devbox, X, 1)])
  await h.tick()
  h.controller.close()
  assert.equal(h.shows[0]!.closed, 1)
  assert.deepEqual(h.logs.at(-1), { type: "permission_dialog_closed", hostId: devbox, agentId: X, reason: "shutdown" })
  h.agents(devbox, row(X, 1), row(Y, 1)); h.reply(devbox, [offer(devbox, X, 1), offer(devbox, Y, 2)])
  assert.equal(await h.tick(), false)
  h.controller.changed(devbox); await flush()
  assert.equal(h.shows.length, 1)
  await h.settle(h.shows[0]!, 1)
  assert.deepEqual(h.decides, [])
})

test("ten options show one dialog with ten buttons and 10 decides the tenth", async () => {
  const h = harness(), options = Array.from({ length: 10 }, (_, n) => ({ optionId: "o" + n, name: "Option " + n, kind: "allow_once" })), request = offer(devbox, X, 1, options)
  h.agents(devbox, row(X, 1)); h.reply(devbox, [request])
  await h.tick()
  assert.deepEqual(h.notifies, [])
  assert.equal(h.shows.length, 1)
  assert.deepEqual(h.shows[0]!.content.buttons, options.map((option, index) => index + 1 + "  " + option.name))
  await h.settle(h.shows[0]!, 10)
  assert.deepEqual(h.decides, [[permissionKey(request.ref), "o9"]])
  assert.deepEqual(h.notifies, [])
})

test("turning dialogs off closes the open dialog", async () => {
  const h = harness()
  h.agents(devbox, row(X, 1)); h.reply(devbox, [offer(devbox, X, 1)])
  await h.tick()
  h.state.enabled = false
  assert.equal(await h.tick(), false)
  assert.equal(h.shows[0]!.closed, 1)
  await h.settle(h.shows[0]!, 1)
  assert.deepEqual(h.decides, [])
  assert.deepEqual(h.logs.map(event => [event.type, event.reason]), [["permission_dialog_shown", undefined], ["permission_dialog_closed", "disabled"]])
})

test("an answered dialog logs when it was shown and what was chosen, without the request text", async () => {
  const h = harness()
  h.agents(devbox, row(X, 1)); h.reply(devbox, [offer(devbox, X, 1)])
  h.state.clock = 1000
  await h.tick()
  h.state.clock = 1400
  await h.settle(h.shows[0]!, 2)
  assert.deepEqual(h.logs, [
    { type: "permission_dialog_shown", hostId: devbox, agentId: X, options: 4 },
    { type: "permission_dialog_answered", hostId: devbox, agentId: X, optionId: "exit-plan-clear-auto", ms: 400 },
  ])
  assert.equal(JSON.stringify(h.logs).includes("ls"), false)
})

test("Escape logs a dismissal with its time", async () => {
  const h = harness()
  h.agents(devbox, row(X, 1)); h.reply(devbox, [offer(devbox, X, 1)])
  await h.tick()
  h.state.clock = 250
  await h.settle(h.shows[0]!, null)
  assert.deepEqual(h.logs, [
    { type: "permission_dialog_shown", hostId: devbox, agentId: X, options: 4 },
    { type: "permission_dialog_dismissed", hostId: devbox, agentId: X, ms: 250 },
  ])
})

test("a dialog closed because its session became focused logs the reason", async () => {
  const h = harness()
  h.agents(devbox, row(X, 1)); h.reply(devbox, [offer(devbox, X, 1)])
  await h.tick()
  h.agents(devbox, row(X, 1, 1))
  await h.tick()
  assert.equal(h.shows[0]!.closed, 1)
  await h.settle(h.shows[0]!, null)
  assert.deepEqual(h.logs, [
    { type: "permission_dialog_shown", hostId: devbox, agentId: X, options: 4 },
    { type: "permission_dialog_closed", hostId: devbox, agentId: X, reason: "focused" },
  ])
})

test("a dialog whose request disappears logs gone, or answered_elsewhere when a receipt shows it was decided", async () => {
  const h = harness(), first = offer(devbox, X, 1), second = offer(devbox, X, 2)
  h.agents(devbox, row(X, 1)); h.reply(devbox, [first])
  await h.tick()
  h.reply(devbox, [])
  h.controller.changed(devbox); await flush()
  assert.equal(h.shows[0]!.closed, 1)
  h.reply(devbox, [second])
  h.controller.changed(devbox); await flush()
  assert.equal(h.shows.length, 2)
  h.reply(devbox, []); h.state.receipts.set(devbox, [{ commandId: permission(9), ref: second.ref, optionId: "reject", digest: "d", state: "applied" }])
  h.controller.changed(devbox); await flush()
  assert.equal(h.shows[1]!.closed, 1)
  assert.deepEqual(h.logs, [
    { type: "permission_dialog_shown", hostId: devbox, agentId: X, options: 4 },
    { type: "permission_dialog_closed", hostId: devbox, agentId: X, reason: "gone" },
    { type: "permission_dialog_shown", hostId: devbox, agentId: X, options: 4 },
    { type: "permission_dialog_closed", hostId: devbox, agentId: X, reason: "answered_elsewhere" },
  ])
})

test("the dialog setting defaults off and round-trips", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "agy-dialogs-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  assert.equal(await readDialogSetting(root), false)
  await writeDialogSetting(root, true)
  assert.equal(await readDialogSetting(root), true)
  await writeDialogSetting(root, false)
  assert.equal(await readDialogSetting(root), false)
  await writeDialogSetting(root, true)
  await writeFile(join(root, "permission-dialogs.json"), "garbage", { mode: 0o600 })
  assert.equal(await readDialogSetting(root), false)
})