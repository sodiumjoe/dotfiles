import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { until } from "./control-support.js"
import type { JsonObject } from "../src/agent/session-config.js"
import { acceptUpward, createCoordinator, parentActivity, parseDelegateRequest, type DelegateRequest } from "../src/delegation/coordinator.js"
import { permissionKey } from "../src/agent/permission-types.js"
import { UnreadyBox, type Pool } from "../src/delegation/pool.js"
import type { ChildView } from "../src/delegation/box.js"
import { parseOfferSet, type ChildOffer, type OfferSet } from "../src/delegation/offers.js"
import type { PermissionRef } from "../src/agent/permission-types.js"
import type { OutboxEntry, ParentLink } from "../src/delegation/outbox.js"
import { unwrapReply } from "../src/delegation/reply.js"
import { createHostRouter } from "../src/hosts/router.js"
import { createRemoteRosters, type RemoteHost } from "../src/hosts/remote-rosters.js"
import type { ProviderId } from "../src/config/validate.js"
import type { RosterRow } from "../src/live/roster.js"
import { RequestError } from "../src/live/errors.js"
import { REQUEST_PROTOCOL } from "../src/live/protocol.js"
import { createMessageOffers, type MessageOffers } from "../src/messaging/pass-through.js"
import { createOfferStore } from "../src/delegation/offer-store.js"
import type { MessageOfferRow } from "../src/messaging/attribution.js"

const own = "f".repeat(64), devbox = "c".repeat(64)
const boxId = (n: number) => String(n).repeat(64)
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const agent = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0")
const parentA: ParentLink = { hostId: devbox, agentId: agent(1) }, parentB: ParentLink = { hostId: devbox, agentId: agent(2) }
const host = (hostId: string, name: string | null, agents: RosterRow[] = []): RemoteHost => ({ hostId, hostname: (name ?? "box") + ".example", name, state: "online", since: null, handlerGeneration: null, agents, error: null })
const row = (agentId: string, activity: "idle" | "working", editors = 0, lastActivityAt: string | null = null): RosterRow => ({ agentId, backendId: "codex-acp", cwd: "/w", createdAt: "2026-11-19T00:00:00.000Z", title: null, lastActivityAt,
  live: { activity, handlerGeneration: agent(90), providerGeneration: agent(91), model: null, mode: null, pendingApprovals: 0, editors, promptEditors: 0, focusedEditors: 0, views: [], lastFocusedAt: null } })
const entry = (text: string, delivered = false): OutboxEntry => ({ submissionId: randomUUID(), state: "answer", stopReason: "end_turn", failure: null, text, delivered, at: "2026-11-19T00:00:00.000Z" })
const view = (childId: string, parent: ParentLink, entries: OutboxEntry[] = [], extra: Partial<ChildView> = {}): ChildView => ({ version: 1, childId, parent, depth: 1, ref: "master", createdAt: "2026-11-19T00:00:00.000Z", open: null, stopped: false, dropped: 0, entries, live: null, title: null, moved: false, ...extra })
const permissionRef = (box: string, childId: string, n: number): PermissionRef => ({ hostId: box, target: { agentId: childId, handlerGeneration: agent(90), providerGeneration: agent(91) }, permissionId: agent(n), revision: 1 })
const offer = (box: string, childId: string, n: number): ChildOffer => ({ ref: permissionRef(box, childId, n), title: "Run " + n, summary: "pay test //fees/...", options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }], originCwd: "/w", toolCallId: "call-" + n, kind: "execute" })
const start = (parent: ParentLink) => ({ op: "start" as const, parent, parentName: "", depth: 1, task: "do it", ref: "master", remote: "github.com/stripe/mint", path: "." })

function world(hosts: RemoteHost[], options: { offerSet?(hostId: string, payload: JsonObject): Promise<JsonObject>; decide?(hostId: string, payload: JsonObject): Promise<JsonObject>; parentRow?(parent: ParentLink): RosterRow | null; deliver?(payload: JsonObject): Promise<JsonObject>; local?(hostId: string, payload: JsonObject): Promise<JsonObject> | undefined; now?: () => number; pool?: Pool; deleteAfterMs?: number; readyMs?: number; log?(event: { type: string } & Record<string, unknown>): void; enrolled?(): Promise<string[]>; activity?(parent: ParentLink): string | null; modes?(hostId: string): boolean; parentSettings?(parent: ParentLink): Promise<{ backendId: ProviderId; mode: string | null } | null>; childName?(boxId: string, childId: string, parentHostId: string): string | null; messages?: { capable?(hostId: string): boolean; empty?(hostId: string): boolean | null; name?(hostId: string, agentId: string): string | null } } = {}) {
  const boxes = new Map<string, ChildView[]>(), offers = new Map<string, Array<{ childId: string; offers: ChildOffer[] }>>(), generations = new Map<string, string>(), calls: Array<{ hostId: string; payload: JsonObject }> = []
  const messageRows = new Map<string, MessageOfferRow[]>()
  const answer = async (hostId: string, payload: JsonObject): Promise<JsonObject> => {
    const views = boxes.get(hostId) ?? []
    if (payload.op === "child-offers") return { state: "offers", handlerGeneration: generations.get(hostId) ?? agent(90), children: structuredClone(offers.get(hostId) ?? []) as never }
    if (payload.op === "message-offers") return { state: "message-offers", handlerGeneration: generations.get(hostId) ?? agent(90), offers: structuredClone(messageRows.get(hostId) ?? []) as never, omitted: 0 }
    if (payload.op === "child-offer-set") return options.offerSet ? options.offerSet(hostId, payload) : { state: "accepted" }
    if (payload.op === "decide") return options.decide ? options.decide(hostId, payload) : { state: "permission", receipt: { state: "applied" } }
    if (payload.op === "children") return { state: "children", children: structuredClone(views) as never, ...(options.modes?.(hostId) ? { modes: true } : {}) }
    if (payload.op === "child-start") { boxes.set(hostId, [...views, view(String(payload.childId), payload.parent as ParentLink, [], options.modes?.(hostId) ? { mode: (payload.mode ?? (payload.inherit as { mode: string } | undefined)?.mode ?? null) as string | null, modeSource: payload.mode ? "requested" : payload.inherit ? "inherited" : "default" } : {})]); return { state: "accepted", childId: payload.childId! } }
    if (payload.op === "child-mark") {
      const value = views.find(item => item.childId === payload.childId)!
      for (const item of value.entries) if ((payload.submissionIds as string[]).includes(item.submissionId)) item.delivered = true
      value.dropped = 0
      return { state: "marked" }
    }
    if (payload.op === "child-stop") return { state: "stopped" }
    if (payload.op === "child-ask") return { state: "accepted" }
    if (payload.op === "deliver") return options.deliver ? options.deliver(payload) : { state: "delivered" }
    throw new Error("unexpected " + String(payload.op))
  }
  const request = async (hostId: string, payload: JsonObject): Promise<JsonObject> => {
    calls.push({ hostId, payload: structuredClone(payload) })
    return options.local?.(hostId, payload) ?? answer(hostId, payload)
  }
  const passing = options.messages
  const messageOffers: MessageOffers | undefined = passing ? createMessageOffers({ hostId: own, hosts: () => structuredClone(hosts), supports: () => true, request, label: hostId => hostId === own ? "laptop" : hosts.find(value => value.hostId === hostId)?.name ?? hostId.slice(0, 12),
    name: async (hostId, agentId) => passing.name?.(hostId, agentId) ?? null, changed: (senders, force) => coordinator.offersChanged(senders, force) }) : undefined
  const coordinator = createCoordinator({ hostId: own, generation: agent(95), hosts: () => structuredClone(hosts), ...(messageOffers && passing ? { messages: { senders: () => messageOffers.senders(), items: sender => messageOffers.items(sender), capable: hostId => hostId === own || (passing.capable?.(hostId) ?? true), empty: hostId => passing.empty?.(hostId) ?? null } } : {}), ...(options.parentRow ? { parentRow: options.parentRow } : {}), ...(options.now ? { now: options.now } : {}), ...(options.pool ? { pool: options.pool } : {}), ...(options.deleteAfterMs ? { deleteAfterMs: options.deleteAfterMs } : {}), ...(options.readyMs ? { readyMs: options.readyMs } : {}), ...(options.log ? { log: options.log } : {}), ...(options.enrolled ? { enrolled: options.enrolled } : {}), ...(options.activity ? { activity: options.activity } : {}), ...(options.parentSettings ? { parentSettings: options.parentSettings } : {}), ...(options.childName ? { childName: options.childName } : {}), request })
  const sent = (op: string) => calls.filter(call => call.payload.op === op)
  return { boxes, offers, generations, calls, coordinator, sent, messageRows, messageOffers: messageOffers! }
}

test("a start picks a same-origin free box first, then borrows, and fails clearly when none is free", async () => {
  const hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001", [row(agent(50), "working")]), host(boxId(3), "other-agency-0003"), host(boxId(2), "climate-agency-0002")]
  const { coordinator, sent } = world(hosts)
  const first = await coordinator.handle(start(parentA))
  assert.deepEqual(first, { state: "starting", childId: first.childId!, box: null })
  await until(async () => sent("child-start").length ? true : undefined)
  assert.deepEqual(sent("child-start").map(call => call.hostId), [boxId(2)])
  assert.deepEqual(sent("child-start")[0]!.payload, { op: "child-start", childId: first.childId!, parent: parentA, depth: 1, task: "do it", ref: "master", remote: "github.com/stripe/mint", path: "." })
  await coordinator.handle(start(parentA))
  await until(async () => sent("child-start").length === 2 ? true : undefined)
  assert.deepEqual(sent("child-start").map(call => call.hostId), [boxId(2), boxId(3)])
  const third = await coordinator.handle(start(parentA))
  assert.equal(third.state, "starting"); assert.equal(third.box, null); assert.match(String(third.childId), /^[0-9a-f-]{36}$/)
  const [failure] = await until(async () => { coordinator.tick(); return sent("deliver").length ? sent("deliver") : undefined })
  assert.equal(sent("child-start").length, 2)
  assert.equal(failure!.hostId, devbox)
  assert.equal(failure!.payload.parentAgentId, parentA.agentId)
  assert.equal(failure!.payload.childId, third.childId)
  assert.match(String(failure!.payload.label), / · failed\]$/)
  assert.match(String(failure!.payload.text), /no free pool box/)
  await pause(50)
  coordinator.tick()
  await pause(50)
  assert.equal(sent("deliver").length, 1)
})

test("answers are delivered in order with labels, a busy parent pauses delivery, and delivered answers are marked", async () => {
  const child = agent(10), first = entry("one"), second = entry("two")
  let refusals = 1
  const { boxes, coordinator, sent } = world([host(devbox, "climate"), host(boxId(2), "climate-agency-0002")], { deliver: async () => { if (refusals-- > 0) throw new RequestError("BUSY", "parent is busy"); return { state: "delivered" } } })
  boxes.set(boxId(2), [view(child, parentA, [entry("old", true), first, second])])
  coordinator.changed(boxId(2))
  await until(async () => sent("deliver").length ? true : undefined)
  await pause(50)
  assert.equal(sent("deliver").length, 1)
  assert.equal(sent("child-mark").length, 0)
  coordinator.changed(devbox)
  await until(async () => sent("child-mark").length ? true : undefined)
  const label = "[Agency child " + child.slice(0, 8) + " · climate-agency-0002 · answer]"
  assert.deepEqual(sent("deliver").map(call => [call.hostId, call.payload.parentAgentId, call.payload.submissionId, call.payload.label, call.payload.text]), [
    [devbox, parentA.agentId, first.submissionId, label, "one"], [devbox, parentA.agentId, first.submissionId, label, "one"], [devbox, parentA.agentId, second.submissionId, label, "two"]])
  assert.deepEqual(sent("child-mark").map(call => [call.hostId, call.payload]), [[boxId(2), { op: "child-mark", childId: child, submissionIds: [first.submissionId, second.submissionId] }]])
  coordinator.changed(devbox)
  await pause(50)
  assert.equal(sent("deliver").length, 3)
})

test("two children of one parent never deliver at the same time", async () => {
  const releases: Array<() => void> = []
  const { boxes, coordinator, sent } = world([host(devbox, "climate"), host(boxId(1), "climate-agency-0001"), host(boxId(2), "climate-agency-0002")], { deliver: () => new Promise(resolve => releases.push(() => resolve({ state: "delivered" }))) })
  boxes.set(boxId(1), [view(agent(11), parentA, [entry("from one")])])
  boxes.set(boxId(2), [view(agent(12), parentA, [entry("from two")])])
  coordinator.changed(boxId(1)); coordinator.changed(boxId(2))
  await until(async () => sent("deliver").length ? true : undefined)
  await pause(50)
  assert.equal(sent("deliver").length, 1)
  releases.shift()!()
  await until(async () => sent("deliver").length === 2 ? true : undefined)
  await pause(50)
  assert.equal(sent("deliver").length, 2)
  releases.shift()!()
  await until(async () => sent("child-mark").length === 2 ? true : undefined)
  assert.deepEqual(sent("deliver").map(call => call.payload.text).sort(), ["from one", "from two"])
})

test("a dropped count is reported once in the next label, and a parent on the laptop is delivered through the same request path", async () => {
  const child = agent(13), laptopParent = { hostId: own, agentId: agent(3) }, local: Array<{ channel: string; payload: unknown }> = []
  const router = createHostRouter({ hostId: own, inventory: { list: async () => [] }, connect: async () => { throw new Error("no connections in this test") },
    local: async (channel, payload) => { local.push({ channel, payload }); return { protocol: REQUEST_PROTOCOL, requestId: randomUUID(), ok: true, result: { state: "delivered" } } } })
  const { boxes, coordinator, sent } = world([host(boxId(2), "laptop-agency-0002")], { local: (hostId, payload) => hostId === own ? router.request({ hostId, channel: "live-request", payload }, AbortSignal.timeout(10000)).then(unwrapReply) : undefined })
  boxes.set(boxId(2), [view(child, laptopParent, [entry("after a gap")], { dropped: 2 })])
  coordinator.changed(boxId(2))
  await until(async () => sent("child-mark").length ? true : undefined)
  boxes.get(boxId(2))![0]!.entries.push(entry("next"))
  coordinator.changed(boxId(2))
  await until(async () => sent("child-mark").length === 2 ? true : undefined)
  const prefix = "[Agency child " + child.slice(0, 8) + " · laptop-agency-0002 · answer"
  assert.deepEqual(sent("deliver").map(call => [call.hostId, call.payload.label, call.payload.text]), [[own, prefix + " · 2 earlier answers were dropped]", "after a gap"], [own, prefix + "]", "next"]])
  assert.deepEqual(local.filter(value => (value.payload as JsonObject).op === "deliver").map(value => [value.channel, (value.payload as JsonObject).parentAgentId]), [["live-request", laptopParent.agentId], ["live-request", laptopParent.agentId]])
  assert.deepEqual(local.filter(value => (value.payload as JsonObject).op === "child-offer-set").map(value => [value.channel, ((value.payload as JsonObject).set as JsonObject).parentAgentId]), [["live-request", laptopParent.agentId]])
  router.close()
})

test("an idle child with no editor is stopped after the idle hour, and a working or watched one is not", async () => {
  const now = Date.parse("2026-11-19T12:00:00.000Z"), old = new Date(now - 3600000 - 1000).toISOString(), recent = new Date(now - 600000).toISOString()
  const [idle, working, watched, fresh] = [agent(21), agent(22), agent(23), agent(24)]
  const hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001", [row(idle, "idle", 0, old)]), host(boxId(2), "climate-agency-0002", [row(working, "working", 0, old)]),
    host(boxId(3), "climate-agency-0003", [row(watched, "idle", 1, old)]), host(boxId(4), "climate-agency-0004", [row(fresh, "idle", 0, recent)])]
  const { boxes, coordinator, sent } = world(hosts, { now: () => now })
  for (const [n, child] of [[1, idle], [2, working], [3, watched], [4, fresh]] as const) boxes.set(boxId(n), [view(child, parentA)])
  for (const n of [1, 2, 3, 4]) coordinator.changed(boxId(n))
  await until(async () => sent("children").length === 4 ? true : undefined)
  await pause(20)
  coordinator.tick()
  await until(async () => sent("child-stop").length ? true : undefined)
  coordinator.tick()
  await pause(50)
  assert.deepEqual(sent("child-stop").map(call => [call.hostId, call.payload]), [[boxId(1), { op: "child-stop", childId: idle }]])
})

test("list shows only the caller's children, and ask or stop for another parent's child is refused", async () => {
  const mine = agent(31), theirs = agent(32)
  const { boxes, coordinator, sent } = world([host(devbox, "climate"), host(boxId(1), "climate-agency-0001"), host(boxId(2), "climate-agency-0002")], { deliver: async () => { throw new RequestError("BUSY", "parent is busy") } })
  boxes.set(boxId(1), [view(mine, parentA, [entry("seen", true), entry("a"), entry("b")], { live: row(mine, "idle").live, title: "Fix the build" })])
  boxes.set(boxId(2), [view(theirs, parentB, [entry("c")], { stopped: true })])
  coordinator.changed(boxId(1)); coordinator.changed(boxId(2))
  await until(async () => sent("children").length === 2 ? true : undefined)
  await pause(20)
  assert.deepEqual(await coordinator.handle({ op: "list", parent: parentA }), { state: "children", children: [{ childId: mine, box: "climate-agency-0001", state: "idle", pendingApprovals: 0, answers: { delivered: 1, undelivered: 2 }, moved: false, title: "Fix the build", mode: null, modeSource: null, modeNote: null }] })
  assert.deepEqual(await coordinator.handle({ op: "list", parent: parentB }), { state: "children", children: [{ childId: theirs, box: "climate-agency-0002", state: "stopped", pendingApprovals: 0, answers: { delivered: 0, undelivered: 1 }, moved: false, title: null, mode: null, modeSource: null, modeNote: null }] })
  const refused = (error: unknown) => error instanceof RequestError && error.code === "NOT_FOUND"
  await assert.rejects(coordinator.handle({ op: "ask", parent: parentA, childId: theirs, text: "more" }), refused)
  await assert.rejects(coordinator.handle({ op: "stop", parent: parentA, childId: theirs }), refused)
  await assert.rejects(coordinator.handle({ op: "ask", parent: parentA, childId: agent(99), text: "more" }), refused)
  assert.equal(sent("child-ask").length + sent("child-stop").length, 0)
  assert.deepEqual(await coordinator.handle({ op: "ask", parent: parentA, childId: mine, text: "more" }), { state: "accepted", childId: mine })
  assert.deepEqual(sent("child-ask").map(call => [call.hostId, call.payload]), [[boxId(1), { op: "child-ask", childId: mine, text: "more" }]])
})

test("a devbox may delegate only for its own agents", async () => {
  const other = "d".repeat(64)
  const { coordinator, calls } = world([host(devbox, "climate"), host(other, "other"), host(boxId(2), "climate-agency-0002")])
  for (const payload of [start(parentA), { op: "list", parent: parentA }, { op: "ask", parent: parentA, childId: agent(40), text: "more" }, { op: "stop", parent: parentA, childId: agent(40) }, { op: "decide", parent: parentA, ref: permissionRef(boxId(2), agent(40), 100), optionId: "allow" }]) {
    const reply = await acceptUpward(payload, other, coordinator) as { ok: boolean; error?: { code: string; message: string } }
    assert.equal(reply.ok, false)
    assert.deepEqual(reply.error, { code: "INVALID", message: "a devbox may only delegate for its own agents" })
  }
  assert.equal(calls.length, 0)
  const malformed = await acceptUpward({ op: "list" }, devbox, coordinator) as { ok: boolean; error?: { code: string } }
  assert.equal(malformed.ok, false); assert.equal(malformed.error?.code, "INVALID")
  const unready = await acceptUpward({ op: "list", parent: parentA }, devbox, undefined) as { ok: boolean; error?: { code: string } }
  assert.equal(unready.error?.code, "UNAVAILABLE")
  const accepted = await acceptUpward({ op: "list", parent: parentA }, devbox, coordinator) as { protocol: string; ok: boolean; result: JsonObject }
  assert.deepEqual([accepted.protocol, accepted.ok, accepted.result], [REQUEST_PROTOCOL, true, { state: "children", children: [] }])
})

test("parseDelegateRequest rejects unknown ops and malformed fields", () => {
  const rejects = (payload: unknown) => assert.throws(() => parseDelegateRequest(payload), (error: unknown) => error instanceof RequestError && error.code === "INVALID", JSON.stringify(payload))
  rejects("list"); rejects(null); rejects({ op: "drop", parent: parentA }); rejects({ op: "list" }); rejects({ op: "list", parent: { hostId: "short", agentId: agent(1) } })
  rejects({ op: "list", parent: { ...parentA, extra: 1 } }); rejects({ op: "list", parent: parentA, extra: 1 })
  rejects({ op: "ask", parent: parentA, childId: "nope", text: "x" }); rejects({ op: "ask", parent: parentA, childId: agent(5) })
  rejects({ ...start(parentA), depth: 65 }); rejects({ ...start(parentA), depth: 1.5 }); rejects({ ...start(parentA), parentName: "x".repeat(257) })
  rejects({ ...start(parentA), ref: "x".repeat(1025) }); rejects({ ...start(parentA), backendId: 7 }); rejects({ ...start(parentA), task: undefined })
  rejects({ ...start(parentA), mode: 7 }); rejects({ ...start(parentA), mode: "" }); rejects({ ...start(parentA), mode: "x".repeat(1025) })
  assert.equal((parseDelegateRequest({ ...start(parentA), mode: "acceptEdits" }) as { mode?: string }).mode, "acceptEdits")
  assert.deepEqual(parseDelegateRequest({ op: "stop", parent: parentA, childId: agent(5) }), { op: "stop", parent: parentA, childId: agent(5) })
  const decided = { op: "decide", parent: parentA, ref: permissionRef(boxId(1), agent(5), 100), optionId: "allow" }
  assert.deepEqual(parseDelegateRequest(decided), decided)
  rejects({ ...decided, ref: { ...decided.ref, revision: 0 } }); rejects({ ...decided, optionId: "" }); rejects({ ...decided, extra: 1 }); rejects({ op: "decide", parent: parentA, ref: decided.ref })
})

test("an answer for a parent that is gone is marked delivered and its child is stopped", async () => {
  const child = agent(10), first = entry("one"), second = entry("two"), events: Array<{ type: string } & Record<string, unknown>> = []
  const { boxes, coordinator, sent } = world([host(devbox, "climate"), host(boxId(2), "climate-agency-0002")], { deliver: async () => ({ state: "gone" }), log: event => events.push(event) })
  boxes.set(boxId(2), [view(child, parentA, [entry("old", true), first, second])])
  coordinator.changed(boxId(2))
  await until(async () => sent("child-stop").length ? true : undefined)
  assert.deepEqual(sent("child-mark").map(call => [call.hostId, call.payload]), [[boxId(2), { op: "child-mark", childId: child, submissionIds: [first.submissionId, second.submissionId] }]])
  assert.deepEqual(sent("child-stop").map(call => [call.hostId, call.payload]), [[boxId(2), { op: "child-stop", childId: child }]])
  assert.deepEqual(events.filter(event => event.type === "child_orphaned"), [{ type: "child_orphaned", childId: child, parentAgentId: parentA.agentId, parentHostId: devbox, boxId: boxId(2) }])
  assert.equal(sent("deliver").length, 1)
  coordinator.changed(boxId(2)); coordinator.changed(devbox)
  await pause(50)
  assert.equal(sent("deliver").length, 1)
  assert.equal(sent("child-stop").length, 1)
})

test("parentActivity reads laptop rows and remote host rows", () => {
  const laptop = { hostId: own, agentId: agent(3) }, rows = [row(laptop.agentId, "working"), { ...row(agent(4), "idle"), live: null }]
  const hosts = [host(devbox, "climate", [row(parentA.agentId, "idle")])]
  assert.equal(parentActivity(laptop, own, rows, hosts), "working")
  assert.equal(parentActivity({ hostId: own, agentId: agent(4) }, own, rows, hosts), null)
  assert.equal(parentActivity({ hostId: own, agentId: agent(5) }, own, rows, hosts), null)
  assert.equal(parentActivity(parentA, own, rows, hosts), "idle")
  assert.equal(parentActivity(parentB, own, rows, hosts), null)
  assert.equal(parentActivity({ hostId: boxId(9), agentId: agent(1) }, own, rows, hosts), null)
})

test("an answer is not delivered while its parent is working and is delivered once it is idle", async () => {
  const child = agent(10), first = entry("one")
  let activity: string | null = "working"
  const { boxes, coordinator, sent } = world([host(devbox, "climate"), host(boxId(2), "climate-agency-0002")], { activity: () => activity })
  boxes.set(boxId(2), [view(child, parentA, [first])])
  coordinator.changed(boxId(2))
  await pause(50)
  coordinator.changed(devbox)
  await pause(50)
  assert.equal(sent("deliver").length, 0)
  activity = "idle"
  coordinator.changed(devbox)
  await until(async () => sent("child-mark").length ? true : undefined)
  assert.equal(sent("deliver").length, 1)
})

test("a read that overlaps a mark does not deliver an answer twice", async () => {
  const child = agent(10), first = entry("one")
  let hold = false, release: () => void = () => undefined, finish: () => void = () => undefined
  const gate = new Promise<void>(resolve => { finish = resolve })
  const { boxes, coordinator, sent } = world([host(devbox, "climate"), host(boxId(2), "climate-agency-0002")], {
    deliver: async () => { await gate; return { state: "delivered" } },
    local: (hostId, payload) => {
      if (hostId !== boxId(2) || payload.op !== "children" || !hold) return undefined
      hold = false
      const snapshot = structuredClone(boxes.get(boxId(2))!)
      return new Promise(resolve => { release = () => resolve({ state: "children", children: snapshot as never }) })
    } })
  boxes.set(boxId(2), [view(child, parentA, [first])])
  coordinator.changed(boxId(2))
  await until(async () => sent("deliver").length ? true : undefined)
  hold = true
  coordinator.changed(boxId(2))
  await until(async () => sent("children").length === 2 ? true : undefined)
  finish()
  await until(async () => sent("child-mark").length ? true : undefined)
  release()
  await pause(50)
  coordinator.changed(devbox)
  await pause(50)
  assert.equal(sent("deliver").length, 1)
})

test("an answer for a parent with unknown activity is still attempted", async () => {
  const { boxes, coordinator, sent } = world([host(devbox, "climate"), host(boxId(2), "climate-agency-0002")], { activity: () => null })
  boxes.set(boxId(2), [view(agent(10), parentA, [entry("one")])])
  coordinator.changed(boxId(2))
  await until(async () => sent("child-mark").length ? true : undefined)
  assert.equal(sent("deliver").length, 1)
})

test("a child's parent is pinned when it starts or is first seen, and a box reply that changes it is not delivered", async () => {
  const seen = agent(60), redirected = entry("to someone else")
  const { boxes, coordinator, sent } = world([host(devbox, "climate"), host(boxId(1), "climate-agency-0001"), host(boxId(2), "climate-agency-0002")])
  boxes.set(boxId(1), [view(seen, parentA, [entry("first")])])
  coordinator.changed(boxId(1))
  await until(async () => sent("child-mark").length ? true : undefined)
  assert.deepEqual(sent("deliver").map(call => [call.hostId, call.payload.parentAgentId, call.payload.text]), [[devbox, parentA.agentId, "first"]])
  boxes.get(boxId(1))![0]!.parent = parentB
  boxes.get(boxId(1))![0]!.entries.push(redirected)
  await coordinator.handle(start(parentA))
  await until(async () => sent("child-start").length ? true : undefined)
  assert.deepEqual(sent("child-start").map(call => call.hostId), [boxId(2)])
  boxes.get(boxId(2))![0]!.parent = parentB
  boxes.get(boxId(2))![0]!.entries.push(entry("also redirected"))
  coordinator.changed(boxId(1)); coordinator.changed(boxId(2))
  await until(async () => sent("children").length >= 4 ? true : undefined)
  await pause(50)
  assert.equal(sent("deliver").length, 1)
  assert.deepEqual(await coordinator.handle({ op: "list", parent: parentB }), { state: "children", children: [] })
  await assert.rejects(coordinator.handle({ op: "ask", parent: parentB, childId: seen, text: "more" }), (error: unknown) => error instanceof RequestError && error.code === "NOT_FOUND")
})

test("a malformed children entry is dropped and the other children still list and deliver", async () => {
  const good = agent(61), bad = view(agent(62), parentA, [entry("bad")])
  const { boxes, coordinator, sent } = world([host(devbox, "climate"), host(boxId(1), "climate-agency-0001")])
  const malformed = [{ ...bad, parent: { hostId: "laptop", agentId: parentA.agentId } }, { ...bad, childId: "not-a-uuid" }, { ...bad, depth: 1.5 }, { ...bad, stopped: "no" }, { ...bad, entries: [{ ...bad.entries[0]!, delivered: "no" }] }, { ...bad, entries: "none" }]
  boxes.set(boxId(1), [...malformed as never[], view(good, parentA, [entry("good")]), null as never, "child" as never])
  coordinator.changed(boxId(1))
  await until(async () => sent("child-mark").length ? true : undefined)
  await pause(50)
  assert.deepEqual(sent("deliver").map(call => [call.payload.childId, call.payload.text]), [[good, "good"]])
  const listed = await coordinator.handle({ op: "list", parent: parentA })
  assert.deepEqual((listed.children as JsonObject[]).map(child => child.childId), [good])
})

test("a start failure whose parent is gone is dropped after three NOT_FOUND replies", async () => {
  const { coordinator, sent } = world([host(devbox, "climate")], { deliver: async () => { throw new RequestError("NOT_FOUND", "parent agent is not live") } })
  await coordinator.handle(start(parentA))
  await pause(20)
  for (const count of [1, 2, 3]) {
    coordinator.tick()
    await until(async () => sent("deliver").length === count ? true : undefined)
    await pause(20)
  }
  coordinator.tick()
  await pause(50)
  assert.equal(sent("deliver").length, 3)
})

test("a start failure older than an hour is dropped even when its parent is only busy", async () => {
  let clock = Date.parse("2026-11-19T12:00:00.000Z")
  const { coordinator, sent } = world([host(devbox, "climate")], { now: () => clock, deliver: async () => { throw new RequestError("BUSY", "parent is busy") } })
  await coordinator.handle(start(parentA))
  await pause(20)
  for (const count of [1, 2, 3, 4]) {
    clock += 900000 - 1000
    coordinator.tick()
    await until(async () => sent("deliver").length === count ? true : undefined)
    await pause(20)
  }
  clock += 5000
  coordinator.tick()
  coordinator.changed(devbox)
  await pause(50)
  assert.equal(sent("deliver").length, 4)
})

const gate = () => { let open!: () => void; const done = new Promise<void>(resolve => { open = resolve }); return { open, done } }
const failed = async (coordinator: { tick(): void }, sent: (op: string) => Array<{ payload: JsonObject }>) => until(async () => { coordinator.tick(); return sent("deliver").length ? sent("deliver") : undefined })

test("replies to a start before choosing a box", { timeout: 5000 }, async () => {
  const held = gate()
  const { coordinator, sent } = world([host(devbox, "climate"), host(boxId(1), "climate-agency-0001")], { local: (_hostId, payload) => payload.op === "children" ? held.done.then(() => ({ state: "children", children: [] })) : undefined })
  const reply = await coordinator.handle(start(parentA))
  assert.deepEqual(reply, { state: "starting", childId: reply.childId!, box: null })
  assert.equal(sent("children").length, 1)
  assert.equal(sent("child-start").length, 0)
  held.open()
  await until(async () => sent("child-start").length ? true : undefined)
  assert.equal(sent("child-start")[0]!.payload.childId, reply.childId)
})

test("never chooses a box with an unreadable child file or a corrupt entry", { timeout: 5000 }, async () => {
  let unreadable = 1, broken = false
  const { boxes, coordinator, sent } = world([host(devbox, "climate"), host(boxId(1), "climate-agency-0001"), host(boxId(2), "climate-agency-0002"), host(boxId(3), "climate-agency-0003")], { local: (hostId, payload) => {
    if (payload.op !== "children") return undefined
    if (hostId === boxId(1)) return Promise.resolve({ state: "children", children: structuredClone(boxes.get(hostId) ?? []) as never, unreadable })
    if (hostId === boxId(3) && broken) return Promise.reject(new RequestError("UNAVAILABLE", "box is unreachable"))
    return undefined
  } })
  boxes.set(boxId(2), [{ childId: "not-a-uuid" } as never])
  coordinator.changed(boxId(3))
  await until(async () => sent("children").length === 1 ? true : undefined)
  broken = true
  coordinator.changed(boxId(3))
  await until(async () => sent("children").length === 2 ? true : undefined)
  await pause(20)
  await coordinator.handle(start(parentA))
  const [failure] = await failed(coordinator, sent)
  assert.match(String(failure!.payload.text), /no free pool box/)
  assert.equal(sent("child-start").length, 0)
  unreadable = 0
  coordinator.changed(boxId(1))
  await until(async () => sent("children").filter(call => call.hostId === boxId(1)).length === 2 ? true : undefined)
  await pause(20)
  await coordinator.handle(start(parentA))
  await until(async () => sent("child-start").length ? true : undefined)
  assert.deepEqual(sent("child-start").map(call => call.hostId), [boxId(1)])
})

test("reads unknown boxes in parallel", { timeout: 5000 }, async () => {
  const held = gate()
  let running = 0, most = 0
  const { coordinator, sent } = world([host(devbox, "climate"), host(boxId(1), "climate-agency-0001"), host(boxId(2), "climate-agency-0002"), host(boxId(3), "climate-agency-0003")], { local: (_hostId, payload) => {
    if (payload.op !== "children") return undefined
    most = Math.max(most, ++running)
    return held.done.then(() => { running--; return { state: "children", children: [] } })
  } })
  await coordinator.handle(start(parentA))
  await until(async () => sent("children").length === 3 ? true : undefined)
  assert.equal(most, 3)
  held.open()
  await until(async () => sent("child-start").length ? true : undefined)
  assert.deepEqual(sent("child-start").map(call => call.hostId), [boxId(1)])
})

test("tries the next box when a start meets BUSY, keeps that box's stopped children, and does not choose it again", { timeout: 5000 }, async () => {
  const old = agent(60)
  const { boxes, coordinator, sent } = world([host(devbox, "climate"), host(boxId(1), "climate-agency-0001"), host(boxId(2), "climate-agency-0002")], { local: (hostId, payload) => payload.op === "child-start" && hostId === boxId(1) ? Promise.reject(new RequestError("BUSY", "this box is already running a child")) : undefined })
  boxes.set(boxId(1), [view(old, parentA, [], { stopped: true })])
  coordinator.changed(boxId(1))
  await until(async () => sent("children").length ? true : undefined)
  await pause(20)
  await coordinator.handle(start(parentA))
  await until(async () => sent("child-start").length === 2 ? true : undefined)
  assert.deepEqual(sent("child-start").map(call => call.hostId), [boxId(1), boxId(2)])
  assert.deepEqual((await listOf(coordinator, parentA)).filter(value => value.childId === old).map(value => [value.box, value.state]), [["climate-agency-0001", "stopped"]])
  assert.deepEqual(await coordinator.handle({ op: "stop", parent: parentA, childId: old }), { state: "stopped", childId: old })
  assert.deepEqual(sent("child-stop").map(call => call.hostId), [boxId(1)])
  const reads = sent("children").filter(call => call.hostId === boxId(1)).length
  const second = await coordinator.handle(start(parentA))
  const [failure] = await failed(coordinator, sent)
  assert.equal(failure!.payload.childId, second.childId)
  assert.match(String(failure!.payload.text), /no free pool box/)
  assert.deepEqual(sent("child-start").map(call => call.hostId), [boxId(1), boxId(2), boxId(1)])
  assert.equal(sent("children").filter(call => call.hostId === boxId(1)).length, reads + 1)
})

test("a restarted coordinator lists a busy child once its box is named, without a further change on the box", { timeout: 5000 }, async () => {
  const child = agent(80), busy = row(child, "working"), hosts = [host(devbox, "climate"), host(boxId(1), null, [busy])]
  const { boxes, coordinator, sent } = world(hosts)
  boxes.set(boxId(1), [view(child, parentA, [], { live: busy.live })])
  coordinator.changed(boxId(1))
  await pause(20)
  assert.equal(sent("children").length, 0)
  hosts[1] = host(boxId(1), "climate-agency-0001", [busy])
  coordinator.tick()
  await until(async () => sent("children").length ? true : undefined)
  await pause(20)
  assert.deepEqual((await listOf(coordinator, parentA)).map(value => [value.childId, value.state]), [[child, "working"]])
})

const waiting = (childId: string, count: number): RosterRow => { const value = row(childId, "working"); return { ...value, live: { ...value.live!, pendingApprovals: count } } }

test("tells the parent once when its child starts waiting for approval, lists the count, and tells it again for a later request", { timeout: 5000 }, async () => {
  const child = agent(81), hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001", [waiting(child, 1)])]
  const { boxes, coordinator, sent } = world(hosts)
  boxes.set(boxId(1), [view(child, parentA, [], { live: waiting(child, 1).live })])
  coordinator.changed(boxId(1))
  await until(async () => sent("deliver").length ? true : undefined)
  const [notice] = sent("deliver")
  assert.equal(notice!.hostId, parentA.hostId)
  assert.equal(notice!.payload.parentAgentId, parentA.agentId)
  assert.match(String(notice!.payload.label), /^\[Agency child [0-9a-f]{8} · climate-agency-0001 · needs approval\]$/)
  assert.match(String(notice!.payload.text), /waiting for 1 permission approval on climate-agency-0001/)
  coordinator.tick()
  coordinator.changed(boxId(1))
  await pause(30)
  assert.equal(sent("deliver").length, 1)
  assert.equal((await listOf(coordinator, parentA))[0]!.pendingApprovals, 1)
  hosts[1] = host(boxId(1), "climate-agency-0001", [waiting(child, 0)])
  coordinator.changed(boxId(1))
  await pause(20)
  hosts[1] = host(boxId(1), "climate-agency-0001", [waiting(child, 1)])
  coordinator.changed(boxId(1))
  await until(async () => sent("deliver").length === 2 ? true : undefined)
})

test("tells a busy parent about its child's approval once the parent is idle", { timeout: 5000 }, async () => {
  let activity = "working"
  const child = agent(82), hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001", [waiting(child, 1)])]
  const { boxes, coordinator, sent } = world(hosts, { activity: () => activity })
  boxes.set(boxId(1), [view(child, parentA, [], { live: waiting(child, 1).live })])
  coordinator.changed(boxId(1))
  await until(async () => sent("children").length ? true : undefined)
  await pause(30)
  assert.equal(sent("deliver").length, 0)
  activity = "idle"
  coordinator.tick()
  await until(async () => sent("deliver").length === 1 ? true : undefined)
})

test("forgets a removed box", { timeout: 5000 }, async () => {
  const child = agent(70), hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001")]
  const { boxes, coordinator, sent } = world(hosts)
  boxes.set(boxId(1), [view(child, parentA)])
  coordinator.changed(boxId(1))
  await until(async () => sent("children").length === 1 ? true : undefined)
  await pause(20)
  assert.deepEqual(((await coordinator.handle({ op: "list", parent: parentA })).children as JsonObject[]).map(value => value.childId), [child])
  const [removed] = hosts.splice(1, 1)
  coordinator.tick()
  assert.deepEqual(await coordinator.handle({ op: "list", parent: parentA }), { state: "children", children: [] })
  hosts.push(removed!)
  boxes.set(boxId(1), [view(child, parentB)])
  coordinator.changed(boxId(1))
  await until(async () => sent("children").length === 2 ? true : undefined)
  await pause(20)
  assert.deepEqual(((await coordinator.handle({ op: "list", parent: parentB })).children as JsonObject[]).map(value => value.childId), [child])
})
const T0 = Date.parse("2026-11-19T12:00:00.000Z")
const made = (n: number) => "e".repeat(60) + String(n).padStart(4, "0")
function fakePool(hosts: RemoteHost[], options: { create?(name: string): Promise<void>; remove?(name: string): Promise<void>; offline?: boolean } = {}) {
  const created: string[] = [], removed: string[] = []
  let next = 0
  const pool: Pool = {
    async create(name) {
      created.push(name)
      await options.create?.(name)
      const hostId = made(++next)
      hosts.push({ ...host(hostId, null), state: options.offline ? "offline" : "online" })
      return { hostId, hostname: "box.example" }
    },
    async remove(name) { removed.push(name); await options.remove?.(name) },
    async unfinished() { return [] },
  }
  return { pool, created, removed }
}
const listOf = async (coordinator: { handle(request: DelegateRequest): Promise<JsonObject> }, parent: ParentLink) => (await coordinator.handle({ op: "list", parent })).children as JsonObject[]

test("creates a box when none is free and starts the child on it, before the box is named", { timeout: 5000 }, async () => {
  const hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001", [row(agent(50), "working")])], pool = fakePool(hosts)
  const { boxes, coordinator, sent } = world(hosts, { pool: pool.pool })
  const first = await coordinator.handle(start(parentA))
  assert.deepEqual(first, { state: "starting", childId: first.childId!, box: null })
  const [call] = await until(async () => sent("child-start").length ? sent("child-start") : undefined)
  const [name] = pool.created, box = hosts.at(-1)!
  assert.match(name!, /^climate-agency-[0-9a-f]{4}$/)
  assert.equal(box.name, null)
  assert.equal(call!.hostId, box.hostId)
  assert.deepEqual((await listOf(coordinator, parentA)).map(value => [value.childId, value.box]), [[first.childId, name]])
  boxes.get(box.hostId)![0]!.entries.push(entry("done"))
  coordinator.changed(box.hostId)
  await until(async () => sent("child-mark").length ? true : undefined)
  assert.deepEqual(sent("deliver").map(value => [value.hostId, value.payload.label, value.payload.text]), [[devbox, "[Agency child " + String(first.childId).slice(0, 8) + " · " + name + " · answer]", "done"]])
  boxes.get(box.hostId)![0]!.stopped = true
  coordinator.changed(box.hostId)
  await until(async () => (await listOf(coordinator, parentA))[0]?.state === "stopped" ? true : undefined)
  await coordinator.handle(start(parentA))
  await until(async () => sent("child-start").length === 2 ? true : undefined)
  assert.deepEqual(sent("child-start").map(value => value.hostId), [box.hostId, box.hostId])
  assert.equal(pool.created.length, 1)
})

test("gives two concurrent starts two new boxes", { timeout: 5000 }, async () => {
  const hosts = [host(devbox, "climate")], held = gate(), pool = fakePool(hosts, { create: () => held.done })
  const { coordinator, sent } = world(hosts, { pool: pool.pool })
  await coordinator.handle(start(parentA)); await coordinator.handle(start(parentB))
  await until(async () => pool.created.length === 2 ? true : undefined)
  assert.notEqual(pool.created[0], pool.created[1])
  held.open()
  await until(async () => sent("child-start").length === 2 ? true : undefined)
  await pause(50)
  assert.deepEqual(new Set(sent("child-start").map(value => value.hostId)), new Set([made(1), made(2)]))
  assert.equal(sent("child-start").length, 2)
  assert.equal(pool.created.length, 2)
})

test("delivers a creation failure once with pay's message and leaves nothing reserved or pending", { timeout: 5000 }, async () => {
  const hosts = [host(devbox, "climate")]
  let refuse = true
  const pool = fakePool(hosts, { create: async () => { if (refuse) throw new Error("pay remote new exited with 1: quota exceeded") } })
  const { coordinator, sent } = world(hosts, { pool: pool.pool })
  const reply = await coordinator.handle(start(parentA))
  const [failure] = await until(async () => sent("deliver").length ? sent("deliver") : undefined)
  assert.equal(failure!.hostId, devbox)
  assert.equal(failure!.payload.childId, reply.childId)
  assert.equal(failure!.payload.label, "[Agency child " + String(reply.childId).slice(0, 8) + " · " + pool.created[0] + " · failed]")
  assert.match(String(failure!.payload.text), /quota exceeded/)
  assert.doesNotMatch(String(failure!.payload.text), /recycle bin/)
  coordinator.tick()
  await pause(50)
  assert.equal(sent("deliver").length, 1)
  assert.deepEqual(await listOf(coordinator, parentA), [])
  await assert.rejects(coordinator.handle({ op: "stop", parent: parentA, childId: String(reply.childId) }), (error: unknown) => error instanceof RequestError && error.code === "NOT_FOUND")
  refuse = false
  await coordinator.handle(start(parentA))
  await until(async () => sent("child-start").length ? true : undefined)
  assert.equal(sent("child-start")[0]!.hostId, made(1))
  assert.equal(pool.created.length, 2)
  assert.deepEqual(pool.removed, [])
})

test("deletes a created box that never became ready and tells the parent where it went", { timeout: 5000 }, async () => {
  const hosts = [host(devbox, "climate")], logs: JsonObject[] = []
  const pool = fakePool(hosts, { create: async name => { throw new UnreadyBox(name + " was not ready after 10 minutes: " + name + " was not listed with a host") } })
  const { coordinator, sent } = world(hosts, { pool: pool.pool, log: event => logs.push(event as JsonObject) })
  const reply = await coordinator.handle(start(parentA))
  const [failure] = await until(async () => sent("deliver").length ? sent("deliver") : undefined)
  const [name] = pool.created, reason = name + " was not ready after 10 minutes: " + name + " was not listed with a host"
  assert.equal(failure!.payload.childId, reply.childId)
  assert.deepEqual(pool.removed, [name])
  assert.deepEqual(logs.filter(event => event.type === "pool_box_abandoned"), [{ type: "pool_box_abandoned", name: name!, reason }])
  assert.equal(failure!.payload.text, "could not create " + name + ": " + reason + "; " + name + " was created but never became ready and was moved to the recycle bin (pay remote recover " + name + " restores it)")
  coordinator.tick()
  await pause(50)
  assert.deepEqual(pool.removed, [name])
  assert.equal(pool.created.length, 1)
  assert.equal(sent("deliver").length, 1)
  assert.deepEqual(await listOf(coordinator, parentA), [])
})

test("reports a created box that never became ready and could not be deleted", { timeout: 5000 }, async () => {
  const hosts = [host(devbox, "climate")], logs: JsonObject[] = []
  const pool = fakePool(hosts, { create: async () => { throw new UnreadyBox("not ready") }, remove: async () => { throw new Error("pay remote delete exited with 1: timeout") } })
  const { coordinator, sent } = world(hosts, { pool: pool.pool, log: event => logs.push(event as JsonObject) })
  await coordinator.handle(start(parentA))
  const [failure] = await until(async () => sent("deliver").length ? sent("deliver") : undefined)
  const [name] = pool.created
  assert.deepEqual(pool.removed, [name])
  assert.deepEqual(logs.map(event => event.type), ["pool_box_abandoned", "pool_delete_failed"])
  assert.equal(logs[1]!.message, "pay remote delete exited with 1: timeout")
  assert.equal(failure!.payload.text, "could not create " + name + ": not ready; " + name + " was created but never became ready, and deleting it failed (pay remote delete exited with 1: timeout); it is still in your pay account")
})

test("creates at most one box per start and delivers its BUSY as the failure", { timeout: 5000 }, async () => {
  const hosts = [host(devbox, "climate")], pool = fakePool(hosts)
  const { coordinator, sent } = world(hosts, { pool: pool.pool, local: (hostId, payload) => payload.op === "child-start" && hostId === made(1) ? Promise.reject(new RequestError("BUSY", "this box is already running a child")) : undefined })
  const reply = await coordinator.handle(start(parentA))
  const [failure] = await failed(coordinator, sent)
  await pause(50)
  assert.equal(pool.created.length, 1)
  assert.equal(sent("child-start").length, 1)
  assert.equal(failure!.payload.childId, reply.childId)
  assert.match(String(failure!.payload.text), /^could not start the child on climate-agency-[0-9a-f]{4}: this box is already running a child$/)
  coordinator.tick()
  await pause(50)
  assert.equal(sent("deliver").length, 1)
  assert.deepEqual(await listOf(coordinator, parentA), [])
})

test("releases a created box that does not come online in time and fails once", { timeout: 5000 }, async () => {
  const hosts = [host(devbox, "climate")], pool = fakePool(hosts, { offline: true })
  const { coordinator, sent } = world(hosts, { pool: pool.pool, readyMs: 50 })
  const reply = await coordinator.handle(start(parentA))
  const [failure] = await until(async () => sent("deliver").length ? sent("deliver") : undefined)
  assert.equal(failure!.payload.childId, reply.childId)
  assert.match(String(failure!.payload.text), /^climate-agency-[0-9a-f]{4} did not come online within /)
  coordinator.tick()
  await pause(50)
  assert.equal(sent("deliver").length, 1)
  assert.deepEqual(await listOf(coordinator, parentA), [])
  hosts[1]!.state = "online"
  coordinator.changed(made(1))
  await coordinator.handle(start(parentA))
  await until(async () => sent("child-start").length ? true : undefined)
  assert.equal(sent("child-start")[0]!.hostId, made(1))
  assert.equal(pool.created.length, 1)
})

test("lists and cancels a child while its box is being created", { timeout: 5000 }, async () => {
  const hosts = [host(devbox, "climate")], held = gate(), pool = fakePool(hosts, { create: () => held.done })
  const { coordinator, sent } = world(hosts, { pool: pool.pool })
  const childId = String((await coordinator.handle(start(parentA))).childId)
  await until(async () => pool.created.length ? true : undefined)
  assert.deepEqual(await listOf(coordinator, parentA), [{ childId, box: pool.created[0]!, state: "creating", pendingApprovals: 0, answers: { delivered: 0, undelivered: 0 }, moved: false, title: null, mode: null, modeSource: null, modeNote: null }])
  assert.deepEqual(await listOf(coordinator, parentB), [])
  await assert.rejects(coordinator.handle({ op: "ask", parent: parentA, childId, text: "more" }), (error: unknown) => error instanceof RequestError && error.code === "BUSY" && error.message === "child " + childId + " is still starting")
  await assert.rejects(coordinator.handle({ op: "ask", parent: parentB, childId, text: "more" }), (error: unknown) => error instanceof RequestError && error.code === "NOT_FOUND")
  await assert.rejects(coordinator.handle({ op: "stop", parent: parentB, childId }), (error: unknown) => error instanceof RequestError && error.code === "NOT_FOUND")
  assert.deepEqual(await coordinator.handle({ op: "stop", parent: parentA, childId }), { state: "stopped", childId })
  assert.deepEqual(await listOf(coordinator, parentA), [])
  held.open()
  await until(async () => hosts.length === 2 ? true : undefined)
  await pause(50)
  coordinator.tick()
  await pause(50)
  assert.equal(sent("child-start").length + sent("deliver").length + sent("child-stop").length, 0)
  await coordinator.handle(start(parentA))
  await until(async () => sent("child-start").length ? true : undefined)
  assert.equal(sent("child-start")[0]!.hostId, made(1))
  assert.equal(pool.created.length, 1)
})

test("deletes a pool box idle for the configured time", { timeout: 5000 }, async () => {
  let clock = T0
  const hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001"), host(boxId(2), "climate-agency-0002")], logs: JsonObject[] = []
  const pool = fakePool(hosts, { remove: async name => { if (name === "climate-agency-0002") throw new Error("pay remote delete exited with 1: not yours") } })
  const { boxes, coordinator, sent } = world(hosts, { pool: pool.pool, deleteAfterMs: 1000, now: () => clock, log: event => logs.push(event as JsonObject) })
  boxes.set(boxId(1), [view(agent(80), parentA, [entry("seen", true)], { stopped: true })])
  coordinator.changed(boxId(1)); coordinator.changed(boxId(2))
  await until(async () => sent("children").length === 2 ? true : undefined)
  await pause(20)
  coordinator.tick()
  clock += 999
  coordinator.tick()
  await pause(20)
  assert.deepEqual(pool.removed, [])
  clock += 1
  coordinator.tick()
  await until(async () => logs.some(event => event.type === "pool_delete_failed") ? true : undefined)
  assert.deepEqual([...pool.removed].sort(), ["climate-agency-0001", "climate-agency-0002"])
  assert.deepEqual(logs.find(event => event.type === "pool_delete_failed"), { type: "pool_delete_failed", hostId: boxId(2), name: "climate-agency-0002", message: "pay remote delete exited with 1: not yours" })
  coordinator.tick()
  clock += 999
  coordinator.tick()
  await pause(50)
  assert.equal(pool.removed.length, 2)
  clock += 1
  coordinator.tick()
  await until(async () => pool.removed.length === 3 ? true : undefined)
  assert.equal(pool.removed[2], "climate-agency-0002")
  await until(async () => logs.filter(event => event.type === "pool_delete_failed").length === 2 ? true : undefined)
  await coordinator.handle(start(parentA))
  await until(async () => sent("child-start").length ? true : undefined)
  assert.deepEqual(sent("child-start").map(value => value.hostId), [boxId(2)])
})

test("does not delete a box that is reserved, starting, being chosen, or already being deleted", { timeout: 5000 }, async () => {
  let clock = T0
  const held = gate(), removing = gate()
  const hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001"), host(boxId(2), "climate-agency-0002"), host(boxId(3), "climate-agency-0003", [row(agent(82), "idle")])]
  const pool = fakePool(hosts, { remove: () => removing.done })
  const { coordinator, sent } = world(hosts, { pool: pool.pool, deleteAfterMs: 1000, now: () => clock, local: (_hostId, payload) => payload.op === "child-start" ? held.done.then(() => ({ state: "accepted", childId: payload.childId! })) : undefined })
  for (const n of [1, 2, 3]) coordinator.changed(boxId(n))
  await until(async () => sent("children").length === 3 ? true : undefined)
  await pause(20)
  coordinator.tick()
  clock += 1000
  await coordinator.handle(start(parentA))
  await until(async () => sent("child-start").length ? true : undefined)
  assert.equal(sent("child-start")[0]!.hostId, boxId(1))
  coordinator.tick()
  await until(async () => pool.removed.length ? true : undefined)
  coordinator.tick()
  await pause(50)
  assert.deepEqual(pool.removed, ["climate-agency-0002"])
  held.open()
  await pause(50)
  coordinator.tick()
  await pause(50)
  assert.deepEqual(pool.removed, ["climate-agency-0002"])
  removing.open()
})

test("does not delete a box that came back online before its children are re-read", { timeout: 5000 }, async () => {
  let clock = T0, hold: ReturnType<typeof gate> | null = null
  const hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001")], pool = fakePool(hosts)
  const { boxes, coordinator, sent } = world(hosts, { pool: pool.pool, deleteAfterMs: 1000, now: () => clock, deliver: async () => { throw new RequestError("BUSY", "parent is busy") },
    local: (hostId, payload) => payload.op === "children" && hold ? hold.done.then(() => ({ state: "children", children: structuredClone(boxes.get(hostId) ?? []) as never })) : undefined })
  boxes.set(boxId(1), [view(agent(81), parentA, [entry("seen", true)], { stopped: true })])
  coordinator.changed(boxId(1))
  await until(async () => sent("children").length ? true : undefined)
  await pause(20)
  coordinator.tick()
  clock += 1000
  hosts[1]!.state = "offline"
  coordinator.tick()
  await pause(20)
  hosts[1]!.state = "online"
  hold = gate()
  boxes.get(boxId(1))![0]!.entries.push(entry("while away"))
  coordinator.tick()
  await pause(20)
  assert.deepEqual(pool.removed, [])
  coordinator.changed(boxId(1))
  coordinator.tick()
  await pause(50)
  assert.deepEqual(pool.removed, [])
  hold.open()
  await until(async () => sent("deliver").length ? true : undefined)
  await pause(20)
  coordinator.tick()
  await pause(50)
  assert.deepEqual(pool.removed, [])
})

test("keeps a box with an unreadable outbox and logs each time it becomes unreadable", { timeout: 5000 }, async () => {
  let clock = T0, unreadable = 1
  const hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001")], pool = fakePool(hosts), logs: JsonObject[] = []
  const { coordinator, sent } = world(hosts, { pool: pool.pool, deleteAfterMs: 1000, now: () => clock, log: event => logs.push(event as JsonObject), local: (_hostId, payload) => payload.op === "children" ? Promise.resolve({ state: "children", children: [], unreadable }) : undefined })
  const unreadables = () => logs.filter(event => event.type === "pool_box_unreadable")
  coordinator.changed(boxId(1))
  await until(async () => sent("children").length ? true : undefined)
  await pause(20)
  coordinator.tick()
  clock += 5000
  coordinator.tick()
  await pause(50)
  assert.deepEqual(pool.removed, [])
  coordinator.changed(boxId(1))
  await until(async () => sent("children").length === 2 ? true : undefined)
  await pause(20)
  assert.deepEqual(unreadables(), [{ type: "pool_box_unreadable", hostId: boxId(1), name: "climate-agency-0001" }])
  unreadable = 0
  coordinator.changed(boxId(1))
  await until(async () => sent("children").length === 3 ? true : undefined)
  await pause(20)
  unreadable = 1
  coordinator.changed(boxId(1))
  await until(async () => sent("children").length === 4 ? true : undefined)
  await pause(20)
  assert.equal(unreadables().length, 2)
})

test("a start on a box resets its idle clock", { timeout: 5000 }, async () => {
  let clock = T0
  const hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001")], pool = fakePool(hosts)
  const { boxes, coordinator, sent } = world(hosts, { pool: pool.pool, deleteAfterMs: 1000, now: () => clock })
  coordinator.changed(boxId(1))
  await until(async () => sent("children").length ? true : undefined)
  await pause(20)
  clock = T0 + 900
  await coordinator.handle(start(parentA))
  await until(async () => sent("child-start").length ? true : undefined)
  await pause(20)
  boxes.get(boxId(1))![0]!.stopped = true
  coordinator.changed(boxId(1))
  await until(async () => sent("children").length >= 2 ? true : undefined)
  await pause(20)
  clock = T0 + 1500
  coordinator.tick()
  await pause(50)
  assert.deepEqual(pool.removed, [])
  clock = T0 + 2000
  coordinator.tick()
  await until(async () => pool.removed.length ? true : undefined)
  assert.deepEqual(pool.removed, ["climate-agency-0001"])
})

test("never deletes a box whose name does not match the pool pattern", { timeout: 5000 }, async () => {
  let clock = T0
  const hosts = [host(devbox, "climate"), host(boxId(1), "scratch"), host(boxId(2), null), host(boxId(3), "climate-agency-12345"), host(boxId(4), "climate-agency-00g1")], pool = fakePool(hosts)
  const { coordinator, sent } = world(hosts, { pool: pool.pool, deleteAfterMs: 1000, now: () => clock })
  for (const n of [1, 2, 3, 4]) coordinator.changed(boxId(n))
  coordinator.changed(devbox)
  await pause(50)
  coordinator.tick()
  clock += 5000
  coordinator.tick()
  await pause(50)
  assert.deepEqual(pool.removed, [])
  assert.equal(sent("children").length, 0)
})

test("starts the idle clock again after a restart", { timeout: 5000 }, async () => {
  let clock = T0
  const hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001")], pool = fakePool(hosts)
  const before = world(hosts, { pool: pool.pool, deleteAfterMs: 1000, now: () => clock })
  before.coordinator.changed(boxId(1))
  await until(async () => before.sent("children").length ? true : undefined)
  await pause(20)
  before.coordinator.tick()
  clock += 600
  const after = world(hosts, { pool: pool.pool, deleteAfterMs: 1000, now: () => clock })
  after.coordinator.changed(boxId(1))
  await until(async () => after.sent("children").length ? true : undefined)
  await pause(20)
  after.coordinator.tick()
  clock += 600
  after.coordinator.tick()
  await pause(50)
  assert.deepEqual(pool.removed, [])
  clock += 400
  after.coordinator.tick()
  await until(async () => pool.removed.length ? true : undefined)
  assert.deepEqual(pool.removed, ["climate-agency-0001"])
})

test("recovers an unfinished box at start and uses it before it is named", { timeout: 5000 }, async () => {
  const hosts = [host(devbox, "climate"), host(made(9), null)], pool = fakePool(hosts), seen: Array<Set<string>> = []
  pool.pool.unfinished = async enrolled => { seen.push(enrolled); return [{ name: "climate-agency-ab12", hostId: made(9), hostname: "box.example" }] }
  const { coordinator, sent } = world(hosts, { pool: pool.pool, enrolled: async () => ["climate.example", "box.example"] })
  await until(async () => seen.length ? true : undefined)
  assert.deepEqual(seen, [new Set(["climate.example", "box.example"])])
  await pause(20)
  await coordinator.handle(start(parentA))
  await until(async () => sent("child-start").length ? true : undefined)
  assert.equal(sent("child-start")[0]!.hostId, made(9))
  assert.deepEqual(pool.created, [])
  assert.deepEqual((await listOf(coordinator, parentA)).map(value => value.box), ["climate-agency-ab12"])
})

test("poolStatus reads pay names and created boxes, and is null when neither is known", { timeout: 5000 }, async () => {
  const hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001", [row(agent(50), "working")]), host(boxId(2), null)], pool = fakePool(hosts)
  const { coordinator, sent } = world(hosts, { pool: pool.pool })
  assert.deepEqual([devbox, boxId(1), boxId(2), boxId(3)].map(hostId => coordinator.poolStatus(hostId)), [false, true, null, null])
  await coordinator.handle(start(parentA))
  await until(async () => sent("child-start").length ? true : undefined)
  const made = hosts.at(-1)!
  assert.equal(made.name, null)
  assert.equal(coordinator.poolStatus(made.hostId), true)
})

const settings = (mode: string | null) => async () => ({ backendId: "claude-agent-acp" as ProviderId, mode })

test("an explicit mode only goes to boxes that accept modes", async () => {
  const hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001"), host(boxId(2), "climate-agency-0002")]
  const { coordinator, sent } = world(hosts, { modes: hostId => hostId === boxId(2) })
  const { childId } = await coordinator.handle({ ...start(parentA), mode: "plan" })
  await until(async () => sent("child-start").length ? true : undefined)
  assert.deepEqual(sent("child-start").map(call => [call.hostId, call.payload]), [[boxId(2), { op: "child-start", childId: childId!, parent: parentA, depth: 1, task: "do it", ref: "master", remote: "github.com/stripe/mint", path: ".", mode: "plan" }]])
  coordinator.changed(boxId(2))
  await until(async () => (await listOf(coordinator, parentA))[0]?.modeSource === "requested" ? true : undefined)
  assert.deepEqual((await listOf(coordinator, parentA)).map(value => [value.modeSource, value.modeNote]), [["requested", null]])
})

test("an explicit mode with no capable box creates one and fails if the new box is old", { timeout: 5000 }, async () => {
  const hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001")], pool = fakePool(hosts)
  const { coordinator, sent } = world(hosts, { pool: pool.pool })
  const { childId } = await coordinator.handle({ ...start(parentA), mode: "plan" })
  const [failure] = await until(async () => { coordinator.tick(); return sent("deliver").length ? sent("deliver") : undefined })
  assert.equal(pool.created.length, 1)
  assert.equal(failure!.payload.childId, childId)
  assert.match(String(failure!.payload.label), / · failed\]$/)
  assert.equal(failure!.payload.text, "the pool box runs an Agency build without delegation modes; push the dotfiles and update the box")
  await pause(50)
  assert.equal(sent("child-start").length, 0)
  assert.equal(sent("deliver").length, 1)
})

test("an inherited mode is sent as inherit to a capable box", async () => {
  const hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001")]
  const { coordinator, sent } = world(hosts, { modes: () => true, parentSettings: settings("acceptEdits") })
  await coordinator.handle(start(parentA))
  const [call] = await until(async () => sent("child-start").length ? sent("child-start") : undefined)
  assert.deepEqual(call!.payload.inherit, { backendId: "claude-agent-acp", mode: "acceptEdits" })
  assert.equal(Object.hasOwn(call!.payload, "mode"), false)
  coordinator.changed(boxId(1))
  await until(async () => (await listOf(coordinator, parentA))[0]?.modeSource === "inherited" ? true : undefined)
  assert.deepEqual((await listOf(coordinator, parentA)).map(value => [value.modeSource, value.modeNote]), [["inherited", null]])
})

test("an inherited mode on an old box starts without it and tells the parent", async () => {
  const hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001")]
  const { coordinator, sent } = world(hosts, { parentSettings: settings("acceptEdits") })
  await coordinator.handle(start(parentA))
  const [call] = await until(async () => sent("child-start").length ? sent("child-start") : undefined)
  assert.equal(Object.hasOwn(call!.payload, "mode"), false)
  assert.equal(Object.hasOwn(call!.payload, "inherit"), false)
  const [notice] = await until(async () => { coordinator.tick(); return sent("deliver").length ? sent("deliver") : undefined })
  assert.match(String(notice!.payload.label), /mode not inherited/)
  assert.match(String(notice!.payload.text), /mode not inherited: the box runs an older build/)
  await pause(50)
  assert.equal(sent("deliver").length, 1)
  assert.deepEqual((await listOf(coordinator, parentA)).map(value => [value.modeSource, value.modeNote]), [["default", "mode not inherited: the box runs an older build"]])
})

test("an inherited mode prefers a capable box over an old one", async () => {
  const hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001"), host(boxId(2), "climate-agency-0002")]
  const { coordinator, sent } = world(hosts, { modes: hostId => hostId === boxId(2), parentSettings: settings("plan") })
  await coordinator.handle(start(parentA))
  await until(async () => sent("child-start").length ? true : undefined)
  assert.deepEqual(sent("child-start").map(call => call.hostId), [boxId(2)])
})

test("a parent with no live mode inherits nothing", async () => {
  const hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001")]
  const { coordinator, sent } = world(hosts, { parentSettings: settings(null) })
  await coordinator.handle(start(parentA))
  const [call] = await until(async () => sent("child-start").length ? sent("child-start") : undefined)
  assert.equal(Object.hasOwn(call!.payload, "mode"), false)
  assert.equal(Object.hasOwn(call!.payload, "inherit"), false)
  await pause(50)
  coordinator.tick()
  await pause(50)
  assert.equal(sent("deliver").length, 0)
})

test("a parent settings error starts the child without inheriting", async () => {
  const hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001")]
  const { coordinator, sent } = world(hosts, { modes: () => true, parentSettings: async () => { throw new Error("offline") } })
  await coordinator.handle(start(parentA))
  const [call] = await until(async () => sent("child-start").length ? sent("child-start") : undefined)
  assert.equal(Object.hasOwn(call!.payload, "inherit"), false)
})

test("list reports the outbox mode source of a capable box, not the laptop's guess", async () => {
  const hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001")]
  const { boxes, coordinator, sent } = world(hosts, { modes: () => true, parentSettings: settings("acceptEdits") })
  await coordinator.handle(start(parentA))
  await until(async () => sent("child-start").length ? true : undefined)
  boxes.get(boxId(1))![0]!.modeSource = "default"; boxes.get(boxId(1))![0]!.mode = null
  coordinator.changed(boxId(1))
  await until(async () => (await listOf(coordinator, parentA))[0]?.modeSource === "default" ? true : undefined)
  assert.deepEqual((await listOf(coordinator, parentA)).map(value => [value.mode, value.modeSource, value.modeNote]), [[null, "default", null]])
})

test("a start on another backend than the parent's sends no inherit and no notice", async () => {
  const hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001")]
  const { coordinator, sent } = world(hosts, { parentSettings: settings("acceptEdits") })
  await coordinator.handle({ ...start(parentA), backendId: "codex-acp" })
  const [call] = await until(async () => sent("child-start").length ? sent("child-start") : undefined)
  assert.equal(Object.hasOwn(call!.payload, "inherit"), false)
  assert.equal(Object.hasOwn(call!.payload, "mode"), false)
  await pause(50)
  coordinator.tick()
  await pause(50)
  assert.equal(sent("deliver").length, 0)
  assert.deepEqual((await listOf(coordinator, parentA)).map(value => [value.modeSource, value.modeNote]), [["default", null]])
})
const pushes = (sent: (op: string) => Array<{ hostId: string; payload: JsonObject }>, parent: ParentLink = parentA) => sent("child-offer-set").filter(call => call.hostId === parent.hostId && (call.payload.set as unknown as OfferSet).parentAgentId === parent.agentId).map(call => parseOfferSet(call.payload.set))
const permissionIds = (set: OfferSet | undefined) => (set?.offers ?? []).map(value => value.ref.permissionId).sort()
const watched = (promptEditors: number) => (parent: ParentLink): RosterRow => { const value = row(parent.agentId, "idle"); return { ...value, live: { ...value.live!, promptEditors } } }

test("a child's offers are pushed to its parent as one full set", { timeout: 5000 }, async () => {
  const [first, second] = [agent(110), agent(111)]
  const hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001", [waiting(first, 1)]), host(boxId(2), "climate-agency-0002", [waiting(second, 1)])]
  const { boxes, offers, coordinator, sent } = world(hosts)
  boxes.set(boxId(1), [view(first, parentA)]); boxes.set(boxId(2), [view(second, parentA)])
  offers.set(boxId(1), [{ childId: first, offers: [offer(boxId(1), first, 100)] }]); offers.set(boxId(2), [{ childId: second, offers: [offer(boxId(2), second, 101)] }])
  coordinator.changed(boxId(1)); coordinator.changed(boxId(2))
  const set = await until(async () => { const last = pushes(sent).at(-1); return last?.offers.length === 2 ? last : undefined })
  assert.equal(set.generation, agent(95))
  assert.deepEqual(set.more, [])
  assert.deepEqual([...set.offers].sort((a, b) => a.toolCallId.localeCompare(b.toolCallId)), [{ ...offer(boxId(1), first, 100), childId: first, box: "climate-agency-0001" }, { ...offer(boxId(2), second, 101), childId: second, box: "climate-agency-0002" }])
  assert.ok(sent("child-offer-set").every(call => call.hostId === devbox && Object.keys(call.payload).sort().join() === "op,set"))
})

test("a child's name reaches its parent's offers only when the name source gives one", { timeout: 5000 }, async () => {
  const child = agent(113), hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001", [waiting(child, 1)])]
  for (const given of ["scout", null]) {
    const calls: unknown[][] = []
    const { boxes, offers, coordinator, sent } = world(hosts, { childName: (...args) => { calls.push(args); return given } })
    boxes.set(boxId(1), [view(child, parentA)])
    offers.set(boxId(1), [{ childId: child, offers: [offer(boxId(1), child, 100)] }])
    coordinator.changed(boxId(1))
    const set = await until(async () => { const last = pushes(sent).at(-1); return last?.offers.length === 1 ? last : undefined })
    if (given) {
      assert.equal(set.offers[0]!.childName, "scout")
      assert.ok(calls.some(args => args[0] === boxId(1) && args[1] === child && args[2] === parentA.hostId))
    } else assert.equal("childName" in set.offers[0]!, false)
  }
})

test("an offer replaced at equal count is pushed by ref", { timeout: 5000 }, async () => {
  const child = agent(112), hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001", [waiting(child, 1)])]
  const { boxes, offers, coordinator, sent } = world(hosts)
  boxes.set(boxId(1), [view(child, parentA)])
  offers.set(boxId(1), [{ childId: child, offers: [offer(boxId(1), child, 100)] }])
  coordinator.changed(boxId(1))
  await until(async () => pushes(sent).length ? true : undefined)
  offers.set(boxId(1), [{ childId: child, offers: [offer(boxId(1), child, 101)] }])
  coordinator.changed(boxId(1))
  await until(async () => pushes(sent).length === 2 ? true : undefined)
  assert.deepEqual(pushes(sent).map(permissionIds), [[agent(100)], [agent(101)]])
  coordinator.changed(boxId(1))
  await until(async () => sent("child-offers").length === 3 ? true : undefined)
  await pause(30)
  assert.equal(pushes(sent).length, 2)
})

test("full state is pushed again when the parent host's Handler generation changes", { timeout: 5000 }, async () => {
  const child = agent(113), hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001", [waiting(child, 1)])]
  const { boxes, offers, coordinator, sent } = world(hosts)
  boxes.set(boxId(1), [view(child, parentA)])
  offers.set(boxId(1), [{ childId: child, offers: [offer(boxId(1), child, 100)] }])
  coordinator.changed(boxId(1))
  const [before] = await until(async () => pushes(sent).length ? pushes(sent) : undefined)
  coordinator.changed(devbox)
  await pause(30)
  assert.equal(pushes(sent).length, 1)
  hosts[0] = { ...host(devbox, "climate"), handlerGeneration: agent(96) }
  coordinator.changed(devbox)
  const after = await until(async () => pushes(sent)[1])
  assert.deepEqual(after.offers, before!.offers)
  assert.ok(after.seq > before!.seq)
  hosts[0] = { ...host(devbox, "climate"), handlerGeneration: agent(96), state: "offline" }
  coordinator.tick()
  hosts[0] = { ...host(devbox, "climate"), handlerGeneration: agent(96) }
  coordinator.changed(devbox)
  const again = await until(async () => pushes(sent)[2])
  assert.deepEqual(permissionIds(again), [agent(100)])
})

test("a parent host that drops and reconnects between reads and ticks gets full state again", { timeout: 5000 }, async t => {
  const child = agent(118), hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001", [waiting(child, 1)])]
  const { boxes, offers, coordinator, sent } = world(hosts)
  let failing = false
  const rosters = createRemoteRosters({ intervalMs: 10, waitMs: 20, backoffMs: 10, maxBackoffMs: 40, list: async () => [{ hostId: devbox, hostname: "climate.example" }],
    wait: async () => { if (failing) throw new Error("BRIDGE_EOF"); await pause(5); return "r1" }, read: async () => ({ handlerGeneration: agent(96), agents: [] }),
    onChange: hostId => { hosts[0] = { ...rosters.hosts()[0]!, name: "climate" }; coordinator.changed(hostId) } })
  t.after(() => rosters.close())
  await until(async () => hosts[0]!.handlerGeneration === agent(96) ? true : undefined)
  boxes.set(boxId(1), [view(child, parentA)])
  offers.set(boxId(1), [{ childId: child, offers: [offer(boxId(1), child, 100)] }])
  coordinator.changed(boxId(1))
  const [before] = await until(async () => pushes(sent).length ? pushes(sent) : undefined)
  await pause(30)
  const count = pushes(sent).length
  failing = true
  await until(async () => rosters.hosts()[0]?.state === "offline" ? true : undefined)
  failing = false
  const after = await until(async () => pushes(sent)[count])
  assert.deepEqual(permissionIds(after), [agent(100)])
  assert.ok(after.seq > before!.seq)
})

test("after the first read of a box every parent of its children gets a push, empty or not", { timeout: 5000 }, async () => {
  const [mine, theirs] = [agent(114), agent(115)]
  const hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001", [waiting(mine, 1)]), host(boxId(2), "climate-agency-0002")]
  const { boxes, offers, coordinator, sent } = world(hosts)
  boxes.set(boxId(1), [view(mine, parentA)]); boxes.set(boxId(2), [view(theirs, parentB)])
  offers.set(boxId(1), [{ childId: mine, offers: [offer(boxId(1), mine, 100)] }])
  coordinator.changed(boxId(1)); coordinator.changed(boxId(2))
  await until(async () => pushes(sent).length && pushes(sent, parentB).length ? true : undefined)
  assert.deepEqual(pushes(sent).map(permissionIds), [[agent(100)]])
  assert.deepEqual(pushes(sent, parentB).map(permissionIds), [[]])
  coordinator.changed(boxId(2))
  await until(async () => sent("child-offers").filter(call => call.hostId === boxId(2)).length === 2 ? true : undefined)
  await pause(30)
  assert.equal(pushes(sent, parentB).length, 1)
})

test("a parent whose only child leaves the box's listing gets an empty set, once", { timeout: 5000 }, async () => {
  const child = agent(119), hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001", [waiting(child, 1)])]
  const { boxes, offers, coordinator, sent } = world(hosts)
  boxes.set(boxId(1), [view(child, parentA)])
  offers.set(boxId(1), [{ childId: child, offers: [offer(boxId(1), child, 100)] }])
  coordinator.changed(boxId(1))
  const [before] = await until(async () => pushes(sent).length ? pushes(sent) : undefined)
  boxes.set(boxId(1), []); offers.set(boxId(1), [])
  coordinator.changed(boxId(1))
  const after = await until(async () => pushes(sent)[1])
  assert.deepEqual(after.offers, [])
  assert.ok(after.seq > before!.seq)
  coordinator.tick()
  coordinator.changed(boxId(1))
  await until(async () => sent("child-offers").length === 3 ? true : undefined)
  await pause(30)
  assert.equal(pushes(sent).length, 2)
})

test("offers of a box that goes offline are withdrawn from its parents", { timeout: 5000 }, async () => {
  const child = agent(116), hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001", [waiting(child, 1)])]
  const { boxes, offers, coordinator, sent } = world(hosts)
  boxes.set(boxId(1), [view(child, parentA)])
  offers.set(boxId(1), [{ childId: child, offers: [offer(boxId(1), child, 100)] }])
  coordinator.changed(boxId(1))
  await until(async () => pushes(sent).length ? true : undefined)
  hosts[1]!.state = "offline"
  coordinator.tick()
  const last = await until(async () => pushes(sent)[1])
  assert.deepEqual(last.offers, [])
  await assert.rejects(coordinator.handle({ op: "decide", parent: parentA, ref: permissionRef(boxId(1), child, 100), optionId: "allow" }), (error: unknown) => error instanceof RequestError && error.code === "INVALID" && error.message === "answered elsewhere or withdrawn")
})

test("a parent host that does not understand child-offer-set keeps the needs-approval message", { timeout: 5000 }, async () => {
  const child = agent(117), hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001", [waiting(child, 1)])]
  const { boxes, offers, coordinator, sent } = world(hosts, { parentRow: watched(1), offerSet: async () => { throw new Error("UNSUPPORTED_CAPABILITY") } })
  boxes.set(boxId(1), [view(child, parentA)])
  offers.set(boxId(1), [{ childId: child, offers: [offer(boxId(1), child, 100)] }])
  coordinator.changed(boxId(1))
  const [notice] = await until(async () => sent("deliver").length ? sent("deliver") : undefined)
  assert.match(String(notice!.payload.label), / · needs approval\]$/)
  offers.set(boxId(1), [{ childId: child, offers: [offer(boxId(1), child, 101)] }])
  coordinator.changed(boxId(1)); coordinator.changed(devbox); coordinator.tick()
  await until(async () => sent("child-offers").length >= 2 ? true : undefined)
  await pause(30)
  assert.equal(sent("child-offer-set").length, 1)
  hosts[0] = { ...host(devbox, "climate"), handlerGeneration: agent(96) }
  coordinator.changed(devbox)
  await until(async () => sent("child-offer-set").length === 2 ? true : undefined)
  assert.deepEqual(permissionIds(parseOfferSet(sent("child-offer-set")[1]!.payload.set)), [agent(101)])
})

test("the needs-approval message is skipped while a prompt-capable editor has the parent open, and sent after five minutes", { timeout: 5000 }, async () => {
  let clock = T0
  const child = agent(118), hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001", [waiting(child, 1)])]
  const { boxes, offers, coordinator, sent } = world(hosts, { now: () => clock, parentRow: watched(1) })
  boxes.set(boxId(1), [view(child, parentA)])
  offers.set(boxId(1), [{ childId: child, offers: [offer(boxId(1), child, 100)] }])
  coordinator.changed(boxId(1))
  await until(async () => pushes(sent).length ? true : undefined)
  await pause(30)
  coordinator.tick()
  clock += 299999
  coordinator.tick()
  await pause(30)
  assert.equal(sent("deliver").length, 0)
  clock += 1
  coordinator.tick()
  await until(async () => sent("deliver").length ? true : undefined)
  coordinator.tick()
  await pause(30)
  assert.equal(sent("deliver").length, 1)
  assert.match(String(sent("deliver")[0]!.payload.label), / · needs approval\]$/)
})

test("a decision for an offered ref reaches the box once and maps its receipt", { timeout: 5000 }, async () => {
  const child = agent(119), hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001", [waiting(child, 1)])], states = ["applied", "withdrawn", "stale", "uncertain", "claimed"]
  const { boxes, offers, coordinator, sent } = world(hosts, { decide: async () => ({ state: "permission", receipt: { state: states.shift()! } }) })
  boxes.set(boxId(1), [view(child, parentA)])
  offers.set(boxId(1), [{ childId: child, offers: [offer(boxId(1), child, 100)] }])
  coordinator.changed(boxId(1))
  await until(async () => pushes(sent).length ? true : undefined)
  const decision = { op: "decide" as const, parent: parentA, ref: permissionRef(boxId(1), child, 100), optionId: "allow" }
  const outcomes = []
  for (let n = 0; n < 5; n++) outcomes.push(await coordinator.handle(decision))
  assert.deepEqual(outcomes, ["applied", "elsewhere", "elsewhere", "unknown", "unknown"].map(outcome => ({ state: "decided", outcome, optionId: "allow" })))
  assert.deepEqual(sent("decide").map(call => [call.hostId, call.payload]), Array.from({ length: 5 }, () => [boxId(1), { op: "decide", ref: decision.ref, optionId: "allow" }]))
  const upward = await acceptUpward(decision, devbox, coordinator) as { ok: boolean }
  assert.equal(upward.ok, true)
  assert.equal(sent("decide").length, 6)
})

test("a decision for another parent's child is refused", { timeout: 5000 }, async () => {
  const [mine, theirs] = [agent(120), agent(121)]
  const hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001", [waiting(mine, 1)]), host(boxId(2), "climate-agency-0002", [waiting(theirs, 1)])]
  const { boxes, offers, coordinator, sent } = world(hosts)
  boxes.set(boxId(1), [view(mine, parentA)]); boxes.set(boxId(2), [view(theirs, parentB)])
  offers.set(boxId(1), [{ childId: mine, offers: [offer(boxId(1), mine, 100)] }]); offers.set(boxId(2), [{ childId: theirs, offers: [offer(boxId(2), theirs, 101)] }])
  coordinator.changed(boxId(1)); coordinator.changed(boxId(2))
  await until(async () => pushes(sent).length && pushes(sent, parentB).length ? true : undefined)
  const refused = (error: unknown) => error instanceof RequestError && error.code === "NOT_FOUND" && error.message === "not your child"
  await assert.rejects(coordinator.handle({ op: "decide", parent: parentA, ref: permissionRef(boxId(2), theirs, 101), optionId: "allow" }), refused)
  await assert.rejects(coordinator.handle({ op: "decide", parent: parentA, ref: permissionRef(boxId(1), agent(122), 102), optionId: "allow" }), refused)
  assert.equal(sent("decide").length, 0)
})

test("a decision for a ref no longer offered is refused", { timeout: 5000 }, async () => {
  const child = agent(123), hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001", [waiting(child, 1)])]
  const { boxes, offers, coordinator, sent } = world(hosts)
  boxes.set(boxId(1), [view(child, parentA)])
  offers.set(boxId(1), [{ childId: child, offers: [offer(boxId(1), child, 100)] }])
  coordinator.changed(boxId(1))
  await until(async () => pushes(sent).length ? true : undefined)
  offers.set(boxId(1), [])
  coordinator.changed(boxId(1))
  await until(async () => pushes(sent).length === 2 ? true : undefined)
  const withdrawn = (error: unknown) => error instanceof RequestError && error.code === "INVALID" && error.message === "answered elsewhere or withdrawn"
  await assert.rejects(coordinator.handle({ op: "decide", parent: parentA, ref: permissionRef(boxId(1), child, 100), optionId: "allow" }), withdrawn)
  await assert.rejects(coordinator.handle({ op: "decide", parent: parentA, ref: permissionRef(boxId(1), child, 104), optionId: "allow" }), withdrawn)
  assert.equal(sent("decide").length, 0)
})

test("the needs-approval text says the prompt also appears in the parent's chat", { timeout: 5000 }, async () => {
  const child = agent(124), hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001", [waiting(child, 2)])]
  const { boxes, coordinator, sent } = world(hosts)
  boxes.set(boxId(1), [view(child, parentA)])
  coordinator.changed(boxId(1))
  const [notice] = await until(async () => sent("deliver").length ? sent("deliver") : undefined)
  assert.match(String(notice!.payload.text), /also appear in your chat when the user opens this session/)
  assert.equal(notice!.payload.text, "This child is waiting for 2 permission approvals on climate-agency-0001, so its turn cannot finish. The prompts also appear in your chat when the user opens this session; otherwise they are answered with :AgencyPermissions in the editor, or with agy permissions on the box. Tell the user; do not try to answer them yourself.")
})


test("a laptop parent whose Handler does not understand child-offer-set is not pushed again", { timeout: 5000 }, async () => {
  const child = agent(125), laptopParent = { hostId: own, agentId: agent(4) }, hosts = [host(boxId(1), "laptop-agency-0001", [waiting(child, 1)])]
  const { boxes, offers, coordinator, sent } = world(hosts, { parentRow: watched(1), offerSet: async () => { throw new Error("UNSUPPORTED_CAPABILITY") } })
  boxes.set(boxId(1), [view(child, laptopParent)])
  offers.set(boxId(1), [{ childId: child, offers: [{ ...offer(boxId(1), child, 100) }, null as never] }])
  coordinator.changed(boxId(1))
  const [notice] = await until(async () => sent("deliver").length ? sent("deliver") : undefined)
  assert.equal(notice!.hostId, own)
  assert.deepEqual(permissionIds(parseOfferSet(sent("child-offer-set")[0]!.payload.set)), [agent(100)])
  offers.set(boxId(1), [{ childId: child, offers: [offer(boxId(1), child, 101)] }])
  coordinator.tick(); coordinator.changed(boxId(1)); coordinator.tick()
  await until(async () => sent("child-offers").length >= 2 ? true : undefined)
  await pause(30)
  assert.equal(sent("child-offer-set").length, 1)
})

test("the needs-approval message is sent after five minutes when the box's offers cannot be read after a capable first read", { timeout: 5000 }, async () => {
  let failing = false, clock = T0
  const child = agent(126), hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001", [waiting(child, 0)])]
  const { boxes, coordinator, sent } = world(hosts, { now: () => clock, parentRow: watched(1), local: (_hostId, payload) => payload.op === "child-offers" && failing ? Promise.reject(new RequestError("UNAVAILABLE", "climate-agency-0001 did not answer in time")) : undefined })
  boxes.set(boxId(1), [view(child, parentA)])
  coordinator.changed(boxId(1))
  await until(async () => pushes(sent).length ? true : undefined)
  await pause(30)
  failing = true
  hosts[1] = host(boxId(1), "climate-agency-0001", [waiting(child, 1)])
  coordinator.changed(boxId(1))
  await until(async () => sent("child-offers").length === 2 ? true : undefined)
  await pause(30)
  assert.equal(sent("deliver").length, 0)
  clock += 300000
  coordinator.tick()
  const [notice] = await until(async () => sent("deliver").length ? sent("deliver") : undefined)
  assert.match(String(notice!.payload.label), / · needs approval\]$/)
})

for (const via of ["changed", "tick"] as const) test("a cached child's first approval is held while a prompt-capable editor has the parent open, seen through " + via, { timeout: 5000 }, async () => {
  let clock = T0
  const child = agent(127), hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001", [waiting(child, 0)])]
  const { boxes, offers, coordinator, sent } = world(hosts, { now: () => clock, parentRow: watched(1) })
  boxes.set(boxId(1), [view(child, parentA)])
  coordinator.changed(boxId(1))
  await until(async () => pushes(sent).length ? true : undefined)
  await pause(30)
  offers.set(boxId(1), [{ childId: child, offers: [offer(boxId(1), child, 100)] }])
  hosts[1] = host(boxId(1), "climate-agency-0001", [waiting(child, 1)])
  if (via === "changed") coordinator.changed(boxId(1)); else coordinator.tick()
  await pause(100)
  assert.equal(sent("deliver").length, 0)
  clock += 299999
  coordinator.tick()
  await pause(30)
  assert.equal(sent("deliver").length, 0)
  clock += 1
  coordinator.tick()
  await until(async () => sent("deliver").length ? true : undefined)
  coordinator.tick()
  await pause(30)
  assert.equal(sent("deliver").length, 1)
})

const messageRow = (receiverHost: string, receiver: string, sender: ParentLink, messageId: string, n: number): MessageOfferRow => ({ messageId, sender, receiverAgentId: receiver, offer: offer(receiverHost, receiver, n) })
const carries = (set: OfferSet) => set.offers.some(value => value.messageId !== undefined) || set.more.some(value => value.messageId !== undefined)

test("a laptop-local receiver's prompt is pushed to its devbox sender with the message ID and decided there", { timeout: 5000 }, async () => {
  const receiver = agent(130), messageId = randomUUID(), hosts = [host(devbox, "climate")]
  const { coordinator, sent, messageRows, messageOffers } = world(hosts, { messages: { name: (hostId, agentId) => hostId === own && agentId === receiver ? "hubble" : null } })
  messageRows.set(own, [messageRow(own, receiver, parentA, messageId, 130)])
  await messageOffers.read(own)
  const set = await until(async () => pushes(sent).at(-1))
  assert.deepEqual(set.offers, [{ ...offer(own, receiver, 130), childId: receiver, box: "laptop", childName: "hubble", messageId }])
  assert.deepEqual(set.more, [])
  const decision = { op: "decide" as const, parent: parentA, ref: permissionRef(own, receiver, 130), optionId: "allow" }
  assert.deepEqual(await coordinator.handle(decision), { state: "decided", outcome: "applied", optionId: "allow" })
  assert.deepEqual(sent("decide").map(call => [call.hostId, call.payload]), [[own, { op: "decide", ref: decision.ref, optionId: "allow" }]])
  const elsewhere = await acceptUpward(decision, boxId(7), coordinator) as { ok: boolean; error?: { code: string } }
  assert.equal(elsewhere.ok, false)
  assert.equal(elsewhere.error?.code, "INVALID")
  assert.equal(sent("decide").length, 1)
  assert.equal((await acceptUpward(decision, devbox, coordinator) as { ok: boolean }).ok, true)
  assert.equal(sent("decide").length, 2)
})

test("a sender and receiver both on the laptop get the prompt in the laptop's own offer set", { timeout: 5000 }, async () => {
  const receiver = agent(131), sender = { hostId: own, agentId: agent(132) }, messageId = randomUUID(), store = createOfferStore()
  const { sent, messageRows, messageOffers } = world([host(devbox, "climate")], { messages: {}, local: (hostId, payload) => hostId === own && payload.op === "child-offer-set" ? Promise.resolve().then(() => { store.apply(parseOfferSet(payload.set)); return { state: "applied" } }) : undefined })
  messageRows.set(own, [messageRow(own, receiver, sender, messageId, 131)])
  await messageOffers.read(own)
  const held = await until(async () => store.get(sender.agentId) ?? undefined)
  assert.deepEqual(held.offers.map(value => [value.childId, value.box, value.messageId]), [[receiver, "laptop", messageId]])
  assert.ok(store.has(sender.agentId, permissionRef(own, receiver, 131)))
  assert.ok(sent("child-offer-set").every(call => call.hostId === own))
})

test("a decision for a ref not pushed to that sender for that message is refused", { timeout: 5000 }, async () => {
  const [first, second] = [agent(133), agent(134)], hosts = [host(devbox, "climate")]
  const { coordinator, sent, messageRows, messageOffers } = world(hosts, { messages: {} })
  messageRows.set(own, [messageRow(own, first, parentA, randomUUID(), 133), messageRow(own, second, parentB, randomUUID(), 134)])
  await messageOffers.read(own)
  await until(async () => pushes(sent).length && pushes(sent, parentB).length ? true : undefined)
  const refused = (error: unknown) => error instanceof RequestError && error.code === "NOT_FOUND" && error.message === "not your child"
  await assert.rejects(coordinator.handle({ op: "decide", parent: parentA, ref: permissionRef(own, second, 134), optionId: "allow" }), refused)
  messageRows.set(own, [messageRow(own, second, parentB, randomUUID(), 134)])
  await messageOffers.read(own)
  await until(async () => pushes(sent).at(-1)?.offers.length === 0 ? true : undefined)
  await assert.rejects(coordinator.handle({ op: "decide", parent: parentA, ref: permissionRef(own, first, 133), optionId: "allow" }), refused)
  assert.equal(sent("decide").length, 0)
})

test("a sender host on an older build gets child offers only while its delegated children's prompts keep flowing", { timeout: 5000 }, async () => {
  const child = agent(135), receiver = agent(136), hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001", [waiting(child, 1)])]
  const old = world(hosts, { messages: { capable: () => false } })
  old.boxes.set(boxId(1), [view(child, parentA)])
  old.offers.set(boxId(1), [{ childId: child, offers: [offer(boxId(1), child, 100)] }])
  old.messageRows.set(own, [messageRow(own, receiver, parentA, randomUUID(), 136)])
  old.coordinator.changed(boxId(1))
  await until(async () => pushes(old.sent).length ? true : undefined)
  await old.messageOffers.read(own)
  old.coordinator.tick()
  await pause(30)
  assert.ok(pushes(old.sent).every(set => !carries(set) && permissionIds(set).join() === agent(100)))
  const messageId = randomUUID(), outcomes: string[] = []
  const freshHosts = hosts.map(value => structuredClone(value))
  const fresh = world(freshHosts, { messages: {}, offerSet: async (_hostId, payload) => {
    const set = parseOfferSet(payload.set)
    outcomes.push(carries(set) ? "invalid" : "accepted")
    if (carries(set)) throw new RequestError("INVALID", "invalid child offer")
    return { state: "accepted" }
  } })
  fresh.boxes.set(boxId(1), [view(child, parentA)])
  fresh.offers.set(boxId(1), [{ childId: child, offers: [offer(boxId(1), child, 100)] }])
  fresh.coordinator.changed(boxId(1))
  await until(async () => pushes(fresh.sent).length ? true : undefined)
  fresh.messageRows.set(own, [messageRow(own, receiver, parentA, messageId, 136)])
  await fresh.messageOffers.read(own)
  await until(async () => outcomes.includes("invalid") && outcomes.at(-1) === "accepted" ? true : undefined)
  const sets = pushes(fresh.sent), failed = sets.findIndex(carries)
  assert.deepEqual(permissionIds(sets[failed + 1]), [agent(100)])
  assert.equal(carries(sets[failed + 1]!), false)
  fresh.messageRows.set(own, [messageRow(own, receiver, parentA, messageId, 136), messageRow(own, receiver, parentA, messageId, 137)])
  await fresh.messageOffers.read(own)
  fresh.offers.set(boxId(1), [{ childId: child, offers: [offer(boxId(1), child, 100), offer(boxId(1), child, 101)] }])
  fresh.coordinator.changed(boxId(1)); fresh.coordinator.changed(devbox); fresh.coordinator.tick()
  await until(async () => permissionIds(pushes(fresh.sent).at(-1)).length === 2 ? true : undefined)
  await pause(30)
  assert.ok(pushes(fresh.sent).slice(failed + 1).every(set => !carries(set)))
  assert.deepEqual(permissionIds(pushes(fresh.sent).at(-1)), [agent(100), agent(101)])
  const before = pushes(fresh.sent).length
  freshHosts[0] = { ...host(devbox, "climate"), handlerGeneration: agent(96) }
  fresh.coordinator.changed(devbox)
  const again = await until(async () => pushes(fresh.sent).slice(before).find(carries))
  assert.deepEqual(again.offers.filter(value => value.messageId === messageId).map(value => value.ref.permissionId).sort(), [agent(136), agent(137)])
})

test("a sender host's prompts come back when its new generation's messaging support is announced after the restart push", { timeout: 5000 }, async () => {
  const receiver = agent(138), messageId = randomUUID(), hosts = [host(devbox, "climate")]
  let capable = true
  const { coordinator, sent, messageRows, messageOffers } = world(hosts, { messages: { capable: () => capable } })
  messageRows.set(own, [messageRow(own, receiver, parentA, messageId, 138)])
  await messageOffers.read(own)
  await until(async () => pushes(sent).some(carries) ? true : undefined)
  capable = false
  const before = pushes(sent).length
  hosts[0] = { ...host(devbox, "climate"), handlerGeneration: agent(97) }
  coordinator.changed(devbox)
  await until(async () => pushes(sent).length > before ? true : undefined)
  assert.equal(carries(pushes(sent).at(-1)!), false)
  capable = true
  const restarted = pushes(sent).length
  coordinator.offersChanged(messageOffers.senders().filter(sender => sender.hostId === devbox), false)
  const back = await until(async () => pushes(sent).slice(restarted).find(carries))
  assert.deepEqual(back.offers.map(value => [value.childId, value.messageId]), [[receiver, messageId]])
  const after = pushes(sent).length
  coordinator.offersChanged(messageOffers.senders().filter(sender => sender.hostId === devbox), false)
  await pause(30)
  assert.equal(pushes(sent).length, after)
})

test("a pool box whose messaging stores are not empty is neither chosen nor deleted", { timeout: 5000 }, async () => {
  let clock = T0
  const hosts = [host(devbox, "climate"), host(boxId(1), "climate-agency-0001"), host(boxId(2), "climate-agency-0002")]
  const pool = fakePool(hosts)
  const { coordinator, sent } = world(hosts, { pool: pool.pool, deleteAfterMs: 1000, now: () => clock, messages: { empty: hostId => hostId === boxId(1) ? false : hostId === boxId(2) ? true : null } })
  coordinator.changed(boxId(1)); coordinator.changed(boxId(2))
  await until(async () => sent("children").length === 2 ? true : undefined)
  await pause(20)
  coordinator.tick()
  clock += 1000
  coordinator.tick()
  await until(async () => pool.removed.length ? true : undefined)
  await pause(20)
  assert.deepEqual(pool.removed, ["climate-agency-0002"])
  const open = world([host(devbox, "climate"), host(boxId(1), "climate-agency-0001"), host(boxId(3), "climate-agency-0003")], { messages: { empty: hostId => hostId === boxId(1) ? false : null } })
  await open.coordinator.handle(start(parentA))
  await until(async () => open.sent("child-start").length ? true : undefined)
  assert.deepEqual(open.sent("child-start").map(call => call.hostId), [boxId(3)])
})

test("a sender with only message offers is resent on a host change and withdrawn when they leave", { timeout: 5000 }, async () => {
  const receiver = agent(138), hosts = [host(devbox, "climate")]
  const { coordinator, sent, messageRows, messageOffers } = world(hosts, { messages: {} })
  coordinator.tick()
  messageRows.set(own, [messageRow(own, receiver, parentA, randomUUID(), 138)])
  await messageOffers.read(own)
  const [before] = await until(async () => pushes(sent).length ? pushes(sent) : undefined)
  coordinator.changed(devbox)
  await pause(30)
  assert.equal(pushes(sent).length, 1)
  hosts[0] = { ...host(devbox, "climate"), handlerGeneration: agent(96) }
  coordinator.changed(devbox)
  const after = await until(async () => pushes(sent)[1])
  assert.deepEqual(after.offers, before!.offers)
  assert.ok(after.seq > before!.seq)
  messageRows.set(own, [])
  await messageOffers.read(own)
  const empty = await until(async () => pushes(sent)[2])
  assert.deepEqual(empty.offers, [])
  coordinator.tick(); coordinator.changed(devbox)
  await messageOffers.read(own)
  await pause(30)
  assert.equal(pushes(sent).length, 3)
  await assert.rejects(coordinator.handle({ op: "decide", parent: parentA, ref: permissionRef(own, receiver, 138), optionId: "allow" }), (error: unknown) => error instanceof RequestError && error.code === "NOT_FOUND")
})

test("drawnIn names a child's parent", async () => {
  const { coordinator, sent } = world([host(devbox, "climate"), host(boxId(1), "climate-agency-0001")])
  const started = await coordinator.handle(start(parentA))
  await until(async () => sent("child-start").length ? true : undefined)
  assert.deepEqual(coordinator.drawnIn(permissionRef(boxId(1), String(started.childId), 1)), [{ parent: parentA, kind: "child" }])
})

test("drawnIn names a message sender for its receiver's request, and nothing for an unrelated agent", () => {
  const ref = permissionRef(boxId(1), agent(70), 1)
  const item = { key: permissionKey(ref), hostId: boxId(1), messageId: agent(71), offer: { ...offer(boxId(1), agent(70), 1), childId: agent(70), box: "b", messageId: agent(71) } }
  const coordinator = createCoordinator({ hostId: own, generation: agent(95), hosts: () => [], request: async () => ({}), messages: { senders: () => [parentA], items: sender => sender.agentId === parentA.agentId ? [item] : [], capable: () => true, empty: () => null } })
  assert.deepEqual(coordinator.drawnIn(ref), [{ parent: parentA, kind: "message" }])
  assert.deepEqual(coordinator.drawnIn(permissionRef(boxId(1), agent(72), 1)), [])
})