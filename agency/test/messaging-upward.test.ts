import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beta, gamma, own, replyItem, requestItem } from "./messaging-support.js"
import type { JsonObject } from "../src/agent/session-config.js"
import { createOfferStore } from "../src/delegation/offer-store.js"
import type { OutboxStore } from "../src/delegation/outbox.js"
import type { HostRole } from "../src/hosts/role.js"
import type { LiveCore } from "../src/live/core.js"
import { RequestError } from "../src/live/errors.js"
import { REQUEST_PROTOCOL } from "../src/live/protocol.js"
import type { AgentAddress } from "../src/names/hub.js"
import { NOT_CONNECTED, OLD_LAPTOP } from "../src/names/naming.js"
import type { NameStore } from "../src/names/store.js"
import type { StoreResult } from "../src/messaging/exchange.js"
import { FOREIGN_SEND, NOT_HUB, unreachable, type MessageItem } from "../src/messaging/model.js"
import { createMessaging } from "../src/messaging/service.js"
import { answerMessageUpward } from "../src/messaging/upward.js"

type Reply = { ok: boolean; result?: JsonObject; error?: { code: string; message: string } }
type Relay = { owners(): number; upward(payload: JsonObject, signal: AbortSignal, channel: string): Promise<unknown> }

function laptop(role: HostRole = "hub", forward: (item: MessageItem, sourceHostId: string) => Promise<StoreResult | "pending"> = async () => ({ state: "stored", reason: null })) {
  const calls: Array<[MessageItem, string]> = []
  const input = { role: async () => role, forward: (item: MessageItem, sourceHostId: string) => { calls.push([item, sourceHostId]); return forward(item, sourceHostId) } }
  const answer = async (payload: unknown, source = beta) => await answerMessageUpward(payload, source, input) as Reply
  return { calls, answer }
}

async function failure(operation: Promise<unknown>): Promise<{ code: string; message: string }> {
  try { await operation } catch (error) { if (error instanceof RequestError) return { code: error.code, message: error.message }; throw error }
  throw new Error("expected the send to fail")
}

test("the laptop forwards a devbox's send and answers pending when the outcome is unknown", async () => {
  const item = requestItem({ sender: { hostId: beta }, receiver: { hostId: gamma } })
  const stored = laptop()
  const reply = await stored.answer({ op: "send", item })
  assert.deepEqual([reply.ok, reply.result], [true, { state: "stored", reason: null }])
  assert.deepEqual(stored.calls, [[item, beta]])
  const pending = laptop("hub", async () => "pending")
  assert.deepEqual((await pending.answer({ op: "send", item })).result, { state: "pending" })
  const busy = laptop("hub", async () => { throw new RequestError("BUSY", "the inbox of agent 12345678 on gamma is full") })
  const refused = await busy.answer({ op: "send", item })
  assert.deepEqual([refused.ok, refused.error], [false, { code: "BUSY", message: "the inbox of agent 12345678 on gamma is full" }])
})

test("a send for another host's agent, a non-request item or a Handler that is not the laptop is refused", async () => {
  const item = requestItem({ sender: { hostId: beta }, receiver: { hostId: gamma } })
  const hub = laptop()
  const refused = async (payload: unknown, source = beta) => { const reply = await hub.answer(payload, source); assert.equal(reply.ok, false); return reply.error! }
  assert.deepEqual(await refused({ op: "send", item }, gamma), { code: "INVALID", message: FOREIGN_SEND })
  for (const payload of [{ op: "send", item: replyItem({ receiver: { hostId: beta } }) }, { op: "send", item, extra: true }, { op: "store", item }, { op: "send", item: { ...item, hop: -1 } }, null])
    assert.equal((await refused(payload)).code, "INVALID", JSON.stringify(payload))
  assert.deepEqual(hub.calls, [])
  for (const role of ["devbox", "standalone"] as const) {
    const other = laptop(role)
    const reply = await other.answer({ op: "send", item })
    assert.deepEqual([reply.ok, reply.error], [false, { code: "UNAVAILABLE", message: NOT_HUB }])
    assert.deepEqual(other.calls, [])
  }
})

async function service(t: TestContext, role: HostRole, options: { relay?: Relay; forward?(item: MessageItem): Promise<StoreResult | "pending"> } = {}) {
  const root = await mkdtemp(join(tmpdir(), "agency-upward-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const A = randomUUID()
  const core = { liveAgents: () => [{ agentId: A, running: new Set<string>() }], liveRows: () => [], known: async (agentId: string) => agentId === A, indexed: async () => false, touch: () => undefined, changed: async () => null } as unknown as LiveCore
  const outboxes = { read: async () => null } as unknown as OutboxStore
  const names = { list: async () => new Map<string, string>() } as unknown as NameStore
  const far = (): AgentAddress => ({ agentId: randomUUID(), hostId: gamma, host: "gamma", name: null })
  let target = far()
  const messaging = createMessaging({ root, hostId: role === "hub" ? own : beta, generation: randomUUID(), core, outboxes, offers: createOfferStore(), names, hostLabel: async () => "beta", resolve: async () => target, environment: () => ({}) as never, stopping: () => false,
    role: async () => role, ...(options.relay ? { relay: { ...options.relay, identified: () => true } } : {}), ...(options.forward ? { forward: options.forward } : {}) })
  t.after(() => messaging.flushed())
  const send = () => { target = far(); return messaging.commands.send(A, target.agentId, "hello") }
  return { messaging, send, A }
}

test("a devbox send reports no laptop, an older laptop, and pending on a lost reply", async t => {
  let owners = 0, answer: (payload: JsonObject) => Promise<unknown> = async () => { throw new Error("unused") }
  const calls: Array<[JsonObject, AbortSignal, string]> = []
  const ok = (result: JsonObject) => async () => ({ protocol: REQUEST_PROTOCOL, requestId: randomUUID(), ok: true, result })
  const w = await service(t, "devbox", { relay: { owners: () => owners, upward: (payload, signal, channel) => { calls.push([payload, signal, channel]); return answer(payload) } } })
  assert.deepEqual(await failure(w.send()), { code: "UNAVAILABLE", message: NOT_CONNECTED })
  assert.equal(calls.length, 0)
  owners = 1
  answer = async () => { throw new Error("UNSUPPORTED_CAPABILITY") }
  assert.deepEqual(await failure(w.send()), { code: "UNAVAILABLE", message: OLD_LAPTOP })
  const [payload, signal, channel] = calls[0]!
  assert.deepEqual([channel, signal instanceof AbortSignal, Object.keys(payload), payload.op], ["message", true, ["op", "item"], "send"])
  const item = payload.item as unknown as MessageItem
  assert.deepEqual([item.key.senderHostId, item.key.senderAgentId, item.key.kind, item.receiver.hostId], [beta, w.A, "request", gamma])
  answer = async () => { throw new Error("BRIDGE_TIMEOUT") }
  const lost = await w.send()
  assert.equal(lost.state, "pending")
  assert.deepEqual((await w.messaging.queues.outbox.list()).map(value => value.key.messageId), [lost.messageId])
  answer = ok({ state: "pending" })
  assert.equal((await w.send()).state, "pending")
  answer = async () => ({ protocol: REQUEST_PROTOCOL, requestId: randomUUID(), ok: false, error: { code: "BUSY", message: "the inbox of agent 12345678 on gamma is full" } })
  assert.deepEqual(await failure(w.send()), { code: "BUSY", message: "the inbox of agent 12345678 on gamma is full" })
  answer = ok({ state: "stored", reason: null })
  const accepted = await w.send()
  assert.equal(accepted.state, "accepted")
  assert.equal((await w.messaging.records.sent.get(accepted.messageId))?.state, "accepted")
  const forwarded: MessageItem[] = []
  const hub = await service(t, "hub", { forward: async value => { forwarded.push(value); return { state: "stored", reason: null } } })
  assert.equal((await hub.send()).state, "accepted")
  assert.equal(forwarded.length, 1)
  const alone = await service(t, "standalone")
  assert.deepEqual(await failure(alone.send()), { code: "UNAVAILABLE", message: unreachable("gamma") })
})