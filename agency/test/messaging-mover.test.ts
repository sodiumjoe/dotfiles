import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { JsonObject } from "../src/agent/session-config.js"
import { bridgeError } from "../src/bridge/protocol.js"
import type { OutboxStore } from "../src/delegation/outbox.js"
import { unwrapReply } from "../src/delegation/reply.js"
import type { RemoteHost } from "../src/hosts/remote-rosters.js"
import type { LiveCore } from "../src/live/core.js"
import { RequestError } from "../src/live/errors.js"
import type { AgentAddress } from "../src/names/hub.js"
import { createMessageCommands } from "../src/messaging/commands.js"
import { createExchange } from "../src/messaging/exchange.js"
import { createLifecycle } from "../src/messaging/lifecycle.js"
import { CHILDREN_REFUSED, hostRemoved, newNonce, olderHost, poolUnknown, unreachable, type FromLabel, type ItemKind, type MessageItem } from "../src/messaging/model.js"
import { createMover } from "../src/messaging/mover.js"
import { answerMessageOp, type MessageHandlers } from "../src/messaging/ops.js"
import { createQueues } from "../src/messaging/queues.js"
import { createRecords } from "../src/messaging/records.js"
import { createRemovals } from "../src/messaging/removals.js"
import { beta, gamma, own } from "./messaging-support.js"

const delta = "d".repeat(64)
const LABELS: Record<string, string> = { [own]: "laptop", [beta]: "beta", [gamma]: "gamma" }
const hostLabel = (hostId: string): string => LABELS[hostId] ?? hostId.slice(0, 12)
type Hook = (hostId: string, payload: JsonObject, run: () => Promise<JsonObject>) => Promise<JsonObject>
type Event = { type: string } & Record<string, unknown>

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

const remote = (hostId: string, name: string | null, state: RemoteHost["state"] = "online"): RemoteHost => ({ hostId, hostname: (name ?? "box") + ".example", name, state, since: null, handlerGeneration: "gen-" + (name ?? "box"), agents: [], error: null })

async function world(t: TestContext, options: { listed?: boolean; settled?(): Promise<void> } = {}) {
  const events: Event[] = [], names = new Map<string, string>(), agents = new Map<string, AgentAddress>()
  const state = {
    hosts: options.listed === false ? [] : [remote(beta, "beta"), remote(gamma, "gamma")],
    enrolled: [beta, gamma],
    pools: new Map<string, boolean>([[beta, false], [gamma, false]]),
    old: new Set<string>(),
    hook: undefined as Hook | undefined,
    requests: [] as Array<{ hostId: string; op: string; kind?: ItemKind }>,
    hellos: [] as Array<{ hostId: string; pool: boolean | null; removed: string[] }>,
    supported: [] as string[],
  }
  const messageLabel = async (hostId: string, agentId: string): Promise<FromLabel> => ({ name: names.get(agentId) ?? null, host: hostLabel(hostId) })
  async function side(hostId: string) {
    const root = await mkdtemp(join(tmpdir(), "agency-mover-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const records = createRecords(root), queues = createQueues(root), local = new Set<string>()
    const exchange = createExchange({ hostId, records, queues, restorable: async agentId => local.has(agentId), known: async agentId => local.has(agentId), child: async () => false, label: agentId => messageLabel(hostId, agentId), hostLabel: async () => hostLabel(hostId), changed: () => undefined, log: event => { events.push({ ...event, on: hostId }) } })
    const lifecycle = createLifecycle({ hostId, records, queues, exchange })
    const core = { liveAgents: () => [...local].map(agentId => ({ agentId, running: new Set<string>() })), touch: () => undefined } as unknown as LiveCore
    const commands = createMessageCommands({ hostId, core, records, queues, exchange, outboxes: { read: async () => null } as unknown as OutboxStore, hopOf: async () => 0,
      resolve: async (target, scope) => {
        const found = agents.get(target)
        if (!found || scope === "local" && found.hostId !== hostId) throw new RequestError("NOT_FOUND", "agent " + target + " is not known on this host")
        return found
      },
      attempt: item => mover.forward(item, hostId) })
    const handlers: MessageHandlers = {
      hello: async hello => { state.hellos.push({ hostId, pool: hello.pool, removed: hello.removed }); await lifecycle.removed(hello.removed); return { state: "hello", handlerGeneration: "gen-" + hostLabel(hostId), empty: await exchange.empty(), owner: false } },
      outgoing: async () => ({ state: "outgoing", items: await exchange.outgoing(), empty: await exchange.empty() }) as unknown as JsonObject,
      store: async (item, from) => ({ ...await exchange.store(item, from) }),
      moved: async outcomes => { await exchange.moved(outcomes); return { state: "marked" } },
      confirm: async (sourceHostId, keys) => { await exchange.confirm(sourceHostId, keys); return { state: "confirmed" } },
    }
    const agent = (name?: string): string => {
      const agentId = randomUUID()
      local.add(agentId)
      agents.set(agentId, { agentId, hostId, host: hostLabel(hostId), name: name ?? null })
      if (name) names.set(agentId, name)
      return agentId
    }
    const queue = async (sender: string, receiver: string, text = "hello"): Promise<MessageItem> => {
      const to = agents.get(receiver)!, messageId = randomUUID(), at = new Date().toISOString()
      await records.sent.put({ version: 1, messageId, senderAgentId: sender, to, hop: 0, state: "sending", outcome: null, replies: 0, notices: 0, approvalAt: null, createdAt: at, activityAt: at })
      return queues.outbox.add({ key: { senderHostId: hostId, senderAgentId: sender, messageId, kind: "request", n: 0 }, receiver: { hostId: to.hostId, agentId: to.agentId }, hop: 0, nonce: newNonce(text), text, final: false, status: "reply", stopReason: null, dropped: 0, count: 0 })
    }
    return { hostId, root, records, queues, exchange, lifecycle, commands, handlers, agent, queue }
  }
  const laptop = await side(own), b = await side(beta), c = await side(gamma)
  const sides = new Map([[own, laptop], [beta, b], [gamma, c]])
  const removals = createRemovals(laptop.root)
  await removals.load()
  let settles = 0
  const mover = createMover({
    root: laptop.root, hostId: own,
    hosts: () => structuredClone(state.hosts),
    enrolled: async () => [...state.enrolled],
    request: async (hostId, payload) => {
      const item = payload.item as { key?: { kind?: ItemKind } } | undefined
      state.requests.push({ hostId, op: String(payload.op), ...(item?.key?.kind ? { kind: item.key.kind } : {}) })
      const run = async (): Promise<JsonObject> => {
        const target = sides.get(hostId)
        if (state.old.has(hostId)) bridgeError("UNSUPPORTED_CAPABILITY")
        if (!target) bridgeError("HOST_UNAVAILABLE")
        return JSON.parse(JSON.stringify(unwrapReply(await answerMessageOp(JSON.parse(JSON.stringify(payload)), target.handlers, { source: "local" }))))
      }
      return state.hook ? state.hook(hostId, payload, run) : run()
    },
    messageLabel, hostLabel,
    poolStatus: hostId => state.pools.get(hostId) ?? null,
    removals,
    settled: async () => { settles++; await options.settled?.() },
    supported: hostId => { state.supported.push(hostId) },
    log: event => { events.push(event) },
  })
  const kinds = (hostId: string, op = "message-store") => state.requests.filter(request => request.hostId === hostId && request.op === op).map(request => request.kind ?? request.op)
  return { mover, state, events, names, agents, removals, laptop, b, c, kinds, settles: () => settles }
}

type World = Awaited<ReturnType<typeof world>>
const once = (match: (hostId: string, payload: JsonObject) => boolean, when: "before" | "after" = "before"): Hook => {
  let spent = false
  return async (hostId, payload, run) => {
    if (spent || !match(hostId, payload)) return run()
    spent = true
    if (when === "after") await run()
    throw new Error("BRIDGE_TIMEOUT")
  }
}
const storing = (target: string, kind: ItemKind, n?: number) => (hostId: string, payload: JsonObject): boolean => {
  const key = (payload.item as { key?: { kind: ItemKind; n: number } } | undefined)?.key
  return hostId === target && payload.op === "message-store" && key?.kind === kind && (n === undefined || key.n === n)
}
async function start(w: World): Promise<void> {
  await w.mover.ready()
  w.mover.changed(beta)
  w.mover.changed(gamma)
  await w.mover.settled()
}
async function pass(w: World, hostId: string): Promise<void> {
  w.mover.changed(hostId)
  await w.mover.settled()
}

test("the mover moves a host's items in order to their destinations, stamps the label from the laptop's records, and marks and confirms them", async t => {
  const w = await world(t)
  const b1 = w.b.agent("scout"), g1 = w.c.agent()
  const first = await w.b.queue(b1, g1, "first"), second = await w.b.queue(b1, g1, "second")
  await start(w)
  const entries = await w.c.queues.inbox.list(g1)
  assert.deepEqual(entries.map(entry => [entry.item.text, entry.from]), [["first", { name: "scout", host: "beta" }], ["second", { name: "scout", host: "beta" }]])
  assert.deepEqual((await w.c.records.received.get(first.key.messageId))?.from, { name: "scout", host: "beta" })
  assert.deepEqual(await w.b.queues.outbox.list(), [])
  assert.deepEqual([(await w.b.records.sent.get(first.key.messageId))?.state, (await w.b.records.sent.get(second.key.messageId))?.state], ["accepted", "accepted"])
  assert.deepEqual([await w.c.queues.seen.has(beta, first.key), await w.c.queues.seen.has(beta, second.key)], [false, false])
  assert.deepEqual(w.kinds(gamma, "message-confirm"), ["message-confirm"])
  assert.equal(w.mover.supports(beta), true)
  assert.equal(w.mover.supports(own), true)
  assert.equal(w.mover.empty(beta), false)
})

test("reply 1's failed move holds reply 2 until reply 1 is stored", async t => {
  const w = await world(t)
  const b1 = w.b.agent(), g1 = w.c.agent()
  const sent = await w.b.queue(b1, g1)
  await start(w)
  const record = (await w.c.records.received.get(sent.key.messageId))!
  await w.c.exchange.respond(record, { text: "one", final: false, status: "reply", stopReason: null })
  await w.c.exchange.respond(record, { text: "two", final: true, status: "reply", stopReason: null })
  w.state.hook = once(storing(beta, "reply", 1))
  await pass(w, gamma)
  assert.deepEqual(await w.b.queues.inbox.list(b1), [])
  assert.deepEqual((await w.c.queues.outbox.list()).map(item => item.key.n), [1, 2])
  assert.deepEqual(w.kinds(beta), ["reply"])
  await pass(w, gamma)
  assert.deepEqual((await w.b.queues.inbox.list(b1)).map(entry => [entry.item.key.n, entry.item.text]), [[1, "one"], [2, "two"]])
  assert.deepEqual(await w.c.queues.outbox.list(), [])
  assert.equal((await w.b.records.sent.get(sent.key.messageId))?.state, "closed")
})

test("a close while the request is pending reaches the receiver after it, and the request is never delivered", async t => {
  const w = await world(t)
  const b1 = w.b.agent(), g1 = w.c.agent()
  await start(w)
  w.state.hook = async (hostId, payload, run) => storing(gamma, "request")(hostId, payload) ? bridgeError("BRIDGE_TIMEOUT") : run()
  const sent = await w.b.commands.send(b1, g1, "hi")
  assert.equal(sent.state, "pending")
  await w.b.commands.close(b1, sent.messageId)
  w.state.hook = undefined
  w.state.requests.length = 0
  await pass(w, beta)
  assert.deepEqual(w.kinds(gamma), ["close"])
  assert.equal(await w.c.records.tombstones.has("received", sent.messageId), true)
  assert.deepEqual(await w.c.queues.inbox.list(g1), [])
  assert.equal(await w.c.records.received.get(sent.messageId), null)
  assert.deepEqual(await w.b.queues.outbox.list(), [])
})

test("a close after a stored request whose move was not marked drops the receiver's waiting entry", async t => {
  const w = await world(t)
  const b1 = w.b.agent(), g1 = w.c.agent()
  await start(w)
  const item = await w.b.queue(b1, g1)
  w.state.hook = once((hostId, payload) => hostId === beta && payload.op === "message-moved")
  await pass(w, beta)
  assert.deepEqual((await w.c.queues.inbox.list(g1)).map(entry => entry.item.key.kind), ["request"])
  assert.deepEqual((await w.b.queues.outbox.list()).map(value => value.key.kind), ["request"])
  await w.b.commands.close(b1, item.key.messageId)
  w.state.requests.length = 0
  await pass(w, beta)
  assert.deepEqual(w.kinds(gamma), ["close"])
  assert.deepEqual(await w.c.queues.inbox.list(g1), [])
  assert.deepEqual([(await w.c.records.received.get(item.key.messageId))?.closedReason, await w.c.records.tombstones.has("received", item.key.messageId)], ["closed", true])
  assert.deepEqual(await w.b.queues.outbox.list(), [])
})

test("a pending laptop request waits while the rosters are still empty at startup, and moves once its host is listed", async t => {
  const w = await world(t, { listed: false })
  const l1 = w.laptop.agent(), g1 = w.c.agent()
  const item = await w.laptop.queue(l1, g1)
  await pass(w, own)
  assert.deepEqual((await w.laptop.queues.outbox.list()).map(value => value.key.messageId), [item.key.messageId])
  assert.deepEqual(await w.laptop.queues.inbox.list(l1), [])
  assert.equal((await w.laptop.records.sent.get(item.key.messageId))?.state, "sending")
  w.state.hosts = [remote(beta, "beta"), remote(gamma, "gamma")]
  await pass(w, gamma)
  assert.deepEqual((await w.c.queues.inbox.list(g1)).map(entry => entry.item.key.messageId), [item.key.messageId])
  assert.deepEqual(await w.laptop.queues.outbox.list(), [])
  assert.equal((await w.laptop.records.sent.get(item.key.messageId))?.state, "accepted")
})

test("a host that comes back online gets a hello at once, without waiting for the minute tick", async t => {
  const w = await world(t)
  await start(w)
  const hellos = (): number => w.state.hellos.filter(hello => hello.hostId === gamma).length
  const before = hellos()
  await pass(w, gamma)
  assert.equal(hellos(), before)
  w.state.hosts = [remote(beta, "beta"), remote(gamma, "gamma", "offline")]
  await pass(w, gamma)
  assert.equal(hellos(), before)
  w.state.hosts = [remote(beta, "beta"), remote(gamma, "gamma")]
  await pass(w, gamma)
  assert.equal(hellos(), before + 1)
  w.state.hosts = [remote(beta, "beta"), { ...remote(gamma, "gamma"), handlerGeneration: "gen-new" }]
  await pass(w, gamma)
  assert.equal(hellos(), before + 2)
  assert.deepEqual(w.state.hellos.at(-1), { hostId: gamma, pool: false, removed: [] })
})

test("support that turns yes for a host's generation is announced once per generation", async t => {
  const w = await world(t)
  w.state.old.add(gamma)
  await start(w)
  assert.deepEqual(w.state.supported, [beta])
  w.state.hosts = [{ ...remote(beta, "beta"), handlerGeneration: "gen-restarted" }, remote(gamma, "gamma")]
  await pass(w, beta)
  assert.deepEqual(w.state.supported, [beta, beta])
  w.mover.tick()
  await w.mover.settled()
  await pass(w, beta)
  assert.deepEqual(w.state.supported, [beta, beta])
  w.state.old.delete(gamma)
  w.state.hosts = [{ ...remote(beta, "beta"), handlerGeneration: "gen-restarted" }, { ...remote(gamma, "gamma"), handlerGeneration: "gen-updated" }]
  await pass(w, gamma)
  assert.deepEqual(w.state.supported, [beta, beta, gamma])
})

test("ready resolves once and later calls do not wait", async t => {
  const gate = deferred()
  const w = await world(t, { settled: () => gate.promise })
  const first = w.mover.ready(), second = w.mover.ready()
  assert.equal(first, second)
  w.mover.changed(own)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual([w.state.hellos, w.state.requests], [[], []])
  gate.resolve()
  await first
  assert.deepEqual(w.state.hellos.map(hello => hello.hostId).sort(), [beta, gamma].sort())
  await w.mover.settled()
  let done = false
  void w.mover.ready().then(() => { done = true })
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(done, true)
  assert.equal(w.mover.ready(), first)
  assert.equal(w.settles(), 1)
})

test("a request stored before a lost acknowledgement is recognized on retry and delivered once with its first label", async t => {
  const w = await world(t)
  const b1 = w.b.agent("scout"), g1 = w.c.agent()
  await start(w)
  const item = await w.b.queue(b1, g1)
  w.state.hook = once(storing(gamma, "request"), "after")
  await pass(w, beta)
  assert.deepEqual((await w.b.queues.outbox.list()).map(value => value.key.messageId), [item.key.messageId])
  w.names.set(b1, "renamed")
  await pass(w, beta)
  const entries = await w.c.queues.inbox.list(g1)
  assert.deepEqual(entries.map(entry => [entry.item.key.messageId, entry.from.name]), [[item.key.messageId, "scout"]])
  assert.equal((await w.c.records.received.get(item.key.messageId))?.from.name, "scout")
  assert.deepEqual(await w.b.queues.outbox.list(), [])
  assert.equal((await w.b.records.sent.get(item.key.messageId))?.state, "accepted")
})

test("items toward a removed host are refused or dropped, and every host gets the removal in its hello", async t => {
  const w = await world(t)
  const b1 = w.b.agent(), b2 = w.b.agent(), g1 = w.c.agent(), g2 = w.c.agent()
  await start(w)
  const request = await w.b.queue(b1, g1)
  const accepted = await w.b.queue(b2, g1)
  await w.b.records.sent.update(accepted.key.messageId, value => { value.state = "accepted" })
  await w.b.queues.outbox.remove([accepted.key])
  const messageId = randomUUID()
  await w.b.queues.outbox.add({ key: { senderHostId: gamma, senderAgentId: g2, messageId, kind: "reply", n: 1 }, receiver: { hostId: beta, agentId: b2 }, hop: 0, nonce: newNonce("answer"), text: "answer", final: false, status: "reply", stopReason: null, dropped: 0, count: 0 })
  await w.removals.record(gamma)
  w.state.enrolled = [beta]
  w.state.hosts = [remote(beta, "beta")]
  await pass(w, beta)
  assert.deepEqual((await w.b.queues.inbox.list(b1)).map(entry => [entry.item.status, entry.item.final, entry.item.text]), [["failed", true, hostRemoved("gamma")]])
  assert.deepEqual(await w.b.queues.outbox.list(), [])
  assert.deepEqual(w.events.filter(event => event.type === "message_reply_dropped" && event.on === undefined).map(event => [event.messageId, event.reason]), [[messageId, hostRemoved("gamma")]])
  assert.deepEqual(w.kinds(gamma), [])
  assert.equal((await w.b.records.sent.get(accepted.key.messageId))?.state, "accepted")
  w.mover.tick()
  await w.mover.settled()
  assert.deepEqual(w.state.hellos.at(-1), { hostId: beta, pool: false, removed: [gamma] })
  assert.deepEqual([(await w.b.records.sent.get(accepted.key.messageId))?.state, (await w.b.records.sent.get(accepted.key.messageId))?.outcome], ["closed", "failed"])
  assert.deepEqual(w.removals.list(), [gamma])
  const reloaded = createRemovals(w.laptop.root)
  await reloaded.load()
  assert.deepEqual(reloaded.list(), [gamma])
})

test("a removed host that is enrolled again is no longer refused once the laptop sees it", async t => {
  const w = await world(t)
  const b1 = w.b.agent(), g1 = w.c.agent()
  await start(w)
  await w.removals.record(gamma)
  w.state.enrolled = [beta]
  w.state.hosts = [remote(beta, "beta")]
  w.mover.tick()
  await w.mover.settled()
  await assert.rejects(w.b.commands.send(b1, g1, "hi"), { code: "INVALID", message: hostRemoved("gamma") })
  w.state.enrolled = [beta, gamma]
  w.state.hosts = [remote(beta, "beta"), remote(gamma, "gamma", "offline")]
  w.mover.tick()
  await w.mover.settled()
  assert.deepEqual(w.removals.list(), [gamma])
  w.state.hosts = [remote(beta, "beta"), remote(gamma, "gamma")]
  w.mover.tick()
  await w.mover.settled()
  assert.deepEqual(w.removals.list(), [])
  const reloaded = createRemovals(w.laptop.root)
  await reloaded.load()
  assert.deepEqual(reloaded.list(), [])
  assert.equal((await w.b.commands.send(b1, g1, "hi")).state, "accepted")
  assert.deepEqual((await w.c.queues.inbox.list(g1)).map(entry => entry.item.text), ["hi"])
})

test("a request from or to a pool box, or a host the laptop cannot place, is refused", async t => {
  const w = await world(t)
  const b1 = w.b.agent(), g1 = w.c.agent(), d1 = randomUUID()
  w.agents.set(d1, { agentId: d1, hostId: delta, host: hostLabel(delta), name: null })
  w.state.hosts = [remote(beta, "beta"), remote(gamma, "gamma"), remote(delta, null)]
  w.state.enrolled = [beta, gamma, delta]
  w.state.pools.set(gamma, true)
  await start(w)
  const item = await w.b.queue(b1, g1)
  await pass(w, beta)
  assert.deepEqual((await w.b.queues.inbox.list(b1)).map(entry => [entry.item.key.messageId, entry.item.text]), [[item.key.messageId, CHILDREN_REFUSED]])
  await assert.rejects(w.b.commands.send(b1, g1, "hi"), { code: "INVALID", message: CHILDREN_REFUSED })
  await assert.rejects(w.c.commands.send(g1, b1, "hi"), { code: "INVALID", message: CHILDREN_REFUSED })
  await assert.rejects(w.b.commands.send(b1, d1, "hi"), { code: "INVALID", message: poolUnknown(hostLabel(delta)) })
  assert.deepEqual(w.kinds(gamma), [])
  assert.deepEqual(JSON.parse(await readFile(join(w.laptop.root, "messages", "pools.json"), "utf8")), { version: 1, hosts: { [beta]: false, [gamma]: true } })
  w.state.pools.delete(gamma)
  await assert.rejects(w.b.commands.send(b1, g1, "again"), { code: "INVALID", message: CHILDREN_REFUSED })
  w.state.enrolled = [beta, delta]
  w.mover.tick()
  await w.mover.settled()
  assert.deepEqual(JSON.parse(await readFile(join(w.laptop.root, "messages", "pools.json"), "utf8")), { version: 1, hosts: { [beta]: false } })
})

test("an item whose source is not its sender's host is dropped and logged", async t => {
  const w = await world(t)
  const b1 = w.b.agent(), g1 = w.c.agent(), l1 = w.laptop.agent()
  await start(w)
  const forged = await w.b.queues.outbox.add({ key: { senderHostId: gamma, senderAgentId: g1, messageId: randomUUID(), kind: "request", n: 0 }, receiver: { hostId: own, agentId: l1 }, hop: 0, nonce: newNonce("forged"), text: "forged", final: false, status: "reply", stopReason: null, dropped: 0, count: 0 })
  const real = await w.b.queue(b1, g1)
  await pass(w, beta)
  assert.deepEqual(w.events.filter(event => event.type === "message_item_forged").map(event => [event.sourceHostId, event.messageId]), [[beta, forged.key.messageId]])
  assert.deepEqual(await w.laptop.queues.inbox.list(l1), [])
  assert.deepEqual(w.kinds(own), [])
  assert.deepEqual((await w.c.queues.inbox.list(g1)).map(entry => entry.item.key.messageId), [real.key.messageId])
  assert.deepEqual(await w.b.queues.outbox.list(), [])
})

test("a host that refuses the hello gets no moves, and a send to it reports an older build", async t => {
  const w = await world(t)
  const b1 = w.b.agent(), g1 = w.c.agent()
  w.state.old.add(gamma)
  await start(w)
  assert.deepEqual([w.mover.supports(gamma), w.mover.supports(beta)], [false, true])
  await w.c.queue(g1, b1)
  w.mover.tick()
  await w.mover.settled()
  assert.deepEqual(w.state.requests.filter(request => request.hostId === gamma).map(request => request.op), ["message-hello"])
  await assert.rejects(w.b.commands.send(b1, g1, "hi"), { code: "UNAVAILABLE", message: olderHost("gamma") })
  w.state.hosts = [remote(beta, "beta"), remote(gamma, "gamma", "offline")]
  await assert.rejects(w.b.commands.send(b1, g1, "hi"), { code: "UNAVAILABLE", message: unreachable("gamma") })
  assert.deepEqual(await w.b.records.sent.list(), [])
  w.state.old.delete(gamma)
  w.state.hosts = [remote(beta, "beta"), { ...remote(gamma, "gamma"), handlerGeneration: "gen-new" }]
  w.state.hook = async (hostId, payload, run) => storing(gamma, "request")(hostId, payload) ? bridgeError("BRIDGE_TIMEOUT") : run()
  const item = await w.b.queue(b1, g1)
  assert.equal(await w.mover.forward(item, beta), "pending")
  assert.equal(w.mover.supports(gamma), true)
  await assert.rejects(w.mover.forward(item, gamma), { code: "INVALID" })
})

test("a request toward an enrolled host the rosters have not listed waits, even before its pool status is known", async t => {
  const w = await world(t, { listed: false })
  w.state.pools.clear()
  const l1 = w.laptop.agent(), g1 = w.c.agent(), g2 = w.c.agent()
  const item = await w.laptop.queue(l1, g1)
  await pass(w, own)
  assert.deepEqual((await w.laptop.queues.outbox.list()).map(value => value.key.messageId), [item.key.messageId])
  assert.deepEqual(await w.laptop.queues.inbox.list(l1), [])
  await assert.rejects(w.laptop.commands.send(l1, g2, "hi"), { code: "UNAVAILABLE", message: unreachable("gamma") })
  w.state.pools.set(gamma, false)
  w.state.hosts = [remote(beta, "beta"), remote(gamma, "gamma")]
  await pass(w, gamma)
  assert.deepEqual((await w.c.queues.inbox.list(g1)).map(entry => entry.item.key.messageId), [item.key.messageId])
})