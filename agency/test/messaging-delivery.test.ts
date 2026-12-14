import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { fixtureBridgeSpawner } from "./fixtures/fixture-bridge.js"
import { until } from "./control-support.js"
import { liveHandlerFixture } from "./live-support.js"
import { beta, messageItem, replyItem, requestItem, sentRecord } from "./messaging-support.js"
import { connectBridge } from "../src/bridge/ssh.js"
import { unwrapReply } from "../src/delegation/reply.js"
import { cleanTurnText } from "../src/agent/excerpt.js"
import { AgentError } from "../src/agent/types.js"
import type { LiveCore } from "../src/live/core.js"
import type { LiveAgent } from "../src/live/state.js"
import { RequestError } from "../src/live/errors.js"
import { createOfferStore } from "../src/delegation/offer-store.js"
import type { ParentOffer } from "../src/delegation/offers.js"
import { createDelivery } from "../src/messaging/delivery.js"
import { createExchange } from "../src/messaging/exchange.js"
import { APPROVAL_HOLD_MS, TURN_INTERRUPTED, approvalPrompt, replyPrompt, requestPrompt, restoreFailed, type FromLabel, type MessageItem } from "../src/messaging/model.js"
import { createQueues } from "../src/messaging/queues.js"
import { createRecords } from "../src/messaging/records.js"

const SCOUT: FromLabel = { name: "scout", host: "beta" }
const START = Date.parse("2026-12-11T00:00:00.000Z")
type Fixture = Awaited<ReturnType<typeof liveHandlerFixture>>
type Row = { role: string; text: string }

async function connect(t: TestContext, f: Fixture) {
  const record = await f.handler(), hostId = f.paths.hostKey, spawnBridge = await fixtureBridgeSpawner()
  const transport = await connectBridge({ hostId, hostname: "fixture" }, { action: "internal-runtime-bridge", requiredCapabilities: ["live-read", "live-wait"], processFactory: () => spawnBridge(process.execPath, [fileURLToPath(new URL("./fixtures/runtime-remote.js", import.meta.url)), JSON.stringify({ root: f.paths.runtimeRoot, hostId, handlerGeneration: record.generation })], { stdio: ["pipe", "pipe", "pipe"] }) })
  t.after(() => transport.close())
  return transport
}

async function handler(t: TestContext) {
  const f = await liveHandlerFixture(t)
  let transport = await connect(t, f)
  const call = async (op: string, payload: Record<string, unknown> = {}) => unwrapReply(await transport.request("live-request", { op, ...payload }, { timeoutMs: 10000 }))
  const store = (item: MessageItem, from: FromLabel = SCOUT) => call("message-store", { item, from })
  const incoming = (agentId: string): MessageItem => requestItem({ sender: { hostId: beta }, receiver: { hostId: f.paths.hostKey, agentId } })
  const users = async (agentId: string) => ((await f.excerpt(agentId, 8)) as { turns: Row[] }).turns.filter(turn => turn.role === "user")
  const idle = (agentId: string) => until(async () => (await f.agents()).find(row => row.agentId === agentId)?.live?.activity === "idle" ? true : undefined, 15000)
  return { f, call, store, incoming, users, idle, reconnect: async () => { transport = await connect(t, f) } }
}

test("a stored request is delivered as one labelled prompt to an idle agent, and storing it again is known", { timeout: 90000 }, async t => {
  const { f, store, incoming, users, idle } = await handler(t), agent = await f.start()
  const item = incoming(agent.agentId)
  assert.deepEqual(await store(item), { state: "stored", reason: null })
  const prompt = cleanTurnText(requestPrompt(item, SCOUT))
  await until(async () => (await users(agent.agentId)).length > 0 ? true : undefined, 15000)
  assert.deepEqual(await users(agent.agentId), [{ role: "user", text: prompt }])
  assert.deepEqual(await store(item, { name: "other", host: "beta" }), { state: "known", reason: null })
  await idle(agent.agentId)
  assert.deepEqual(await users(agent.agentId), [{ role: "user", text: prompt }])
  const queues = createQueues(f.paths.persistentRoot), records = createRecords(f.paths.persistentRoot)
  assert.deepEqual(await queues.inbox.list(agent.agentId), [])
  await until(async () => (await records.received.get(item.key.messageId))?.state === "closed" ? true : undefined, 15000)
  assert.equal((await records.received.get(item.key.messageId))?.closedReason, "replied")
  await f.verifyZeroSurvivors()
})

test("a request to a stopped, indexed agent restores it and is delivered", { timeout: 90000 }, async t => {
  const { f, store, incoming, users } = await handler(t), agent = await f.start()
  await f.prompt(agent.agentId, "hello")
  await f.stop(agent.agentId)
  const item = incoming(agent.agentId)
  assert.deepEqual(await store(item), { state: "stored", reason: null })
  const prompt = cleanTurnText(requestPrompt(item, SCOUT))
  await until(async () => (await users(agent.agentId)).some(turn => turn.text === prompt) ? true : undefined, 15000)
  assert.ok((await f.agents()).find(row => row.agentId === agent.agentId)?.live)
  await f.verifyZeroSurvivors()
})

test("inbox delivery and a delegation deliver to one agent never start overlapping turns", { timeout: 90000 }, async t => {
  const { f, call, store, incoming, users, idle } = await handler(t), agent = await f.start()
  const items = [incoming(agent.agentId), incoming(agent.agentId)]
  const requests = [1, 2].map(n => ({ parentAgentId: agent.agentId, childId: randomUUID(), submissionId: randomUUID(), label: "[child " + n + "]", text: "the answer" }))
  const deliver = async (request: typeof requests[number]): Promise<unknown> => {
    for (;;) {
      try { return await call("deliver", request) } catch (error) {
        if (!(error instanceof RequestError) || error.code !== "BUSY") throw error
        await new Promise(resolve => setTimeout(resolve, 5))
      }
    }
  }
  const results = await Promise.all([...items.map(item => store(item)), ...requests.map(deliver)])
  assert.deepEqual(results, [...items.map(() => ({ state: "stored", reason: null })), ...requests.map(() => ({ state: "delivered" }))])
  const expected = [...items.map(item => cleanTurnText(requestPrompt(item, SCOUT))), ...requests.map(request => request.label + " the answer")]
  const turnEvents = async () => (await f.events()).filter(event => event.agentId === agent.agentId && (event.type === "turn_submitted" || event.type === "turn_finished")).map(event => event.type)
  await until(async () => (await turnEvents()).filter(type => type === "turn_finished").length === expected.length ? true : undefined, 15000)
  await idle(agent.agentId)
  assert.deepEqual(await turnEvents(), expected.flatMap(() => ["turn_submitted", "turn_finished"]))
  assert.deepEqual((await users(agent.agentId)).map(turn => turn.text).sort(), [...expected].sort())
  await f.verifyZeroSurvivors()
})

test("an entry found submitting after a Handler restart is interrupted, never resubmitted, and its sender gets an interrupted reply", { timeout: 90000 }, async t => {
  const { f, call, store, incoming, reconnect } = await handler(t), agent = await f.start()
  const held = f.prompt(agent.agentId, "held").catch(() => undefined)
  await until(async () => (await f.providerRequests()).some(frame => JSON.stringify(frame).includes("held")) ? true : undefined, 15000)
  const item = incoming(agent.agentId)
  assert.deepEqual(await store(item), { state: "stored", reason: null })
  await f.stopHandler()
  await held
  assert.ok(await createQueues(f.paths.persistentRoot).inbox.update(agent.agentId, item.key, entry => { entry.state = "submitting"; entry.generation = randomUUID() }))
  await f.restart()
  await reconnect()
  const outgoing = await until(async () => { const value = await call("message-outgoing"); return (value.items as MessageItem[]).length > 0 ? value : undefined }, 15000)
  const items = outgoing.items as MessageItem[]
  assert.equal(items.length, 1)
  assert.equal(items[0]!.key.messageId, item.key.messageId)
  assert.equal(items[0]!.key.kind, "reply")
  assert.equal(items[0]!.status, "interrupted")
  assert.equal(items[0]!.final, true)
  assert.equal(items[0]!.text, TURN_INTERRUPTED)
  assert.equal(outgoing.empty, false)
  assert.deepEqual(await createQueues(f.paths.persistentRoot).inbox.list(agent.agentId), [])
  const prompts = (await f.providerRequests()).filter(frame => frame.method === "session/prompt")
  assert.equal(prompts.length, 1)
  await f.verifyZeroSurvivors()
})

test("a store with a malformed from label is refused", { timeout: 90000 }, async t => {
  const { f, store, incoming } = await handler(t), agent = await f.start()
  const item = incoming(agent.agentId)
  await assert.rejects(store(item, { name: "Bad", host: "x" }), { code: "INVALID" })
  assert.deepEqual(await createQueues(f.paths.persistentRoot).inbox.list(agent.agentId), [])
  assert.equal(await createRecords(f.paths.persistentRoot).received.get(item.key.messageId), null)
  await f.verifyZeroSurvivors()
})

type FakeAgent = { agentId: string; phase: "ready"; tuple: { agentId: string; handlerGeneration: string; providerGeneration: string }; activity: string; receipts: Set<string> }

async function unit(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "agency-delivery-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const clock = { now: START }
  const records = createRecords(root, () => clock.now), queues = createQueues(root, () => clock.now)
  const agents = new Map<string, FakeAgent>(), indexed = new Set<string>(), events: ({ type: string } & Record<string, unknown>)[] = []
  const submits: Array<{ agentId: string; submissionId: string; text: string }> = [], restores: string[] = [], refusals: unknown[] = []
  let restoreError: unknown = null
  const own = "f".repeat(64), offers = createOfferStore(), editors = new Map<string, number>(), pass = { through: false }
  const live = (agentId: string, providerGeneration: string = randomUUID()): FakeAgent => {
    const agent: FakeAgent = { agentId, phase: "ready", tuple: { agentId, handlerGeneration: randomUUID(), providerGeneration }, activity: "idle", receipts: new Set() }
    agents.set(agentId, agent)
    return agent
  }
  const chains = new Map<string, Promise<unknown>>()
  const core = {
    liveAgents: () => [...agents.values()].map(agent => ({ ...agent, turns: { inspect: (id: string) => agent.receipts.has(id) ? { submissionId: id } : null } })) as unknown as LiveAgent[],
    liveRows: () => [...agents.values()].map(agent => ({ agentId: agent.agentId, live: { activity: agent.activity, promptEditors: 1 } })),
    messageEditors: (agentId: string) => editors.get(agentId) ?? 0,
    submitAcp: async (tuple: { agentId: string }, request: { submissionId: string; prompt: Array<{ text: string }> }) => {
      if (refusals.length) throw refusals.shift()
      const agent = agents.get(tuple.agentId)!
      agent.receipts.add(request.submissionId)
      submits.push({ agentId: tuple.agentId, submissionId: request.submissionId, text: request.prompt[0]!.text })
      return { submissionId: request.submissionId }
    },
    restore: async (agentId: string) => {
      restores.push(agentId)
      if (restoreError) throw restoreError
      live(agentId)
      return { agentId }
    },
    delivering: <T>(agentId: string, run: () => Promise<T>): Promise<T> => {
      const current = (chains.get(agentId) ?? Promise.resolve()).then(run)
      chains.set(agentId, current.catch(() => undefined))
      return current
    },
  } as unknown as LiveCore
  const exchange = createExchange({ hostId: own, records, queues, restorable: async agentId => agents.has(agentId) || indexed.has(agentId), known: async agentId => agents.has(agentId) || indexed.has(agentId), child: async () => false, label: async () => ({ name: null, host: "laptop" }), hostLabel: async () => "laptop", now: () => clock.now, changed: () => undefined })
  const delivery = createDelivery({ core, records, queues, exchange, offers, passThrough: () => pass.through, environment: () => ({}), stopping: () => false, now: () => clock.now, log: event => { events.push(event) } })
  return { root, clock, records, queues, exchange, delivery, agents, indexed, events, submits, restores, refusals, live, own, offers, editors, pass, failRestore: (error: unknown) => { restoreError = error } }
}

type Unit = Awaited<ReturnType<typeof unit>>
const request = (w: Unit, agentId: string): MessageItem => messageItem("request", { receiver: { hostId: w.own, agentId } }, beta, w.own)

test("a refused submission returns the entry to waiting", async t => {
  const w = await unit(t), agentId = randomUUID()
  w.live(agentId)
  const item = request(w, agentId)
  await w.exchange.store(item, SCOUT)
  w.refusals.push(new AgentError("BUSY"))
  await w.delivery.run()
  const [entry] = await w.queues.inbox.list(agentId)
  assert.equal(entry?.state, "waiting")
  assert.equal(w.submits.length, 0)
  assert.equal((await w.records.received.get(item.key.messageId))?.state, "delivering")
  await w.delivery.run()
  assert.deepEqual(w.submits.map(value => value.text), [requestPrompt(item, SCOUT)])
  assert.deepEqual(await w.queues.inbox.list(agentId), [])
  assert.equal((await w.records.received.get(item.key.messageId))?.state, "working")
})

test("a submitting entry whose provider generation is gone is interrupted, not resubmitted", async t => {
  const w = await unit(t), agentId = randomUUID()
  w.live(agentId, "g2")
  const item = request(w, agentId)
  await w.exchange.store(item, SCOUT)
  await w.queues.inbox.update(agentId, item.key, entry => { entry.state = "submitting"; entry.generation = "g1" })
  await w.delivery.run()
  assert.equal(w.submits.length, 0)
  assert.deepEqual(await w.queues.inbox.list(agentId), [])
  const [reply] = await w.queues.outbox.list()
  assert.equal(reply?.key.kind, "reply")
  assert.equal(reply?.status, "interrupted")
  assert.equal(reply?.final, true)
  assert.equal(reply?.text, TURN_INTERRUPTED)
  assert.equal((await w.records.received.get(item.key.messageId))?.state, "closed")
})

test("a transient restore failure is retried only after its backoff", async t => {
  const w = await unit(t), agentId = randomUUID()
  w.indexed.add(agentId)
  await w.exchange.store(request(w, agentId), SCOUT)
  w.failRestore(new RequestError("FAILED", "startup failed"))
  for (let index = 0; index < 10; index++) await w.delivery.run()
  assert.equal(w.restores.length, 1)
  w.clock.now = START + 59000
  await w.delivery.run({ restores: true })
  assert.equal(w.restores.length, 1)
  w.clock.now = START + 61000
  await w.delivery.run({ restores: true })
  assert.equal(w.restores.length, 2)
  assert.equal((await w.queues.inbox.list(agentId)).length, 1)
  assert.equal(w.submits.length, 0)
})

test("a reply for a sender whose restore fails permanently is dropped and logged", async t => {
  const w = await unit(t), sender = randomUUID(), receiver = randomUUID()
  const item = replyItem({ sender: { hostId: w.own, agentId: sender }, receiver: { agentId: receiver } })
  await w.records.sent.put(sentRecord({ messageId: item.key.messageId, senderAgentId: sender, to: { agentId: receiver, hostId: beta, host: "beta", name: null }, state: "accepted" }))
  assert.deepEqual(await w.exchange.store(item, SCOUT), { state: "stored", reason: null })
  w.failRestore(new RequestError("NOT_FOUND", "agent " + sender + " is not known on this host"))
  await w.delivery.run()
  assert.deepEqual(w.restores, [sender])
  assert.deepEqual(await w.queues.inbox.list(sender), [])
  assert.ok(w.events.some(event => event.type === "message_reply_dropped" && event.messageId === item.key.messageId))
  assert.equal(w.submits.length, 0)
  await w.delivery.run()
  assert.deepEqual(w.restores, [sender])
})

test("a reply stored before a crash that skipped its seen key is not delivered twice when its source retries", async t => {
  const w = await unit(t), sender = randomUUID(), receiver = randomUUID()
  w.live(sender)
  const item = replyItem({ sender: { hostId: w.own, agentId: sender }, receiver: { agentId: receiver } })
  await w.records.sent.put(sentRecord({ messageId: item.key.messageId, senderAgentId: sender, to: { agentId: receiver, hostId: beta, host: "beta", name: null }, state: "accepted" }))
  const update = w.records.sent.update
  w.records.sent.update = async () => { w.records.sent.update = update; throw new Error("crash") }
  await assert.rejects(w.exchange.store(item, SCOUT), { message: "crash" })
  assert.equal(await w.queues.seen.has(beta, item.key), false)
  await w.delivery.run()
  assert.deepEqual(w.submits.map(value => value.text), [replyPrompt(item, SCOUT)])
  assert.deepEqual(await w.queues.inbox.list(sender), [])
  assert.deepEqual(await w.exchange.store(item, SCOUT), { state: "known", reason: null })
  assert.deepEqual(await w.queues.inbox.list(sender), [])
  await w.delivery.run()
  assert.equal(w.submits.length, 1)
  const next = { ...item, key: { ...item.key, n: 2 } }
  assert.deepEqual(await w.exchange.store(next, SCOUT), { state: "stored", reason: null })
})

test("a target whose session file is gone gets its request closed with a failed reply", async t => {
  const w = await unit(t), agentId = randomUUID()
  w.indexed.add(agentId)
  const item = request(w, agentId)
  await w.exchange.store(item, SCOUT)
  const reason = "agent " + agentId + " cannot be restored: its codex-acp session file is missing"
  w.failRestore(new RequestError("NOT_FOUND", reason))
  await w.delivery.run()
  assert.deepEqual(await w.queues.inbox.list(agentId), [])
  const [reply] = await w.queues.outbox.list()
  assert.equal(reply?.key.messageId, item.key.messageId)
  assert.equal(reply?.status, "failed")
  assert.equal(reply?.final, true)
  assert.equal(reply?.text, restoreFailed(reason))
  const record = await w.records.received.get(item.key.messageId)
  assert.equal(record?.state, "closed")
  assert.equal(record?.closedReason, "failed")
})

const RECEIVER: FromLabel = { name: "hubble", host: "beta" }
let offerSeq = 0

async function approvals(t: TestContext) {
  const w = await unit(t), sender = randomUUID(), receiver = randomUUID(), messageId = randomUUID()
  w.live(sender)
  await w.records.sent.put(sentRecord({ messageId, senderAgentId: sender, to: { agentId: receiver, hostId: beta, host: "beta", name: null }, state: "accepted" }))
  const item = (kind: "approval" | "reply", n: number): MessageItem => messageItem(kind, { sender: { hostId: w.own, agentId: sender }, receiver: { agentId: receiver }, messageId, n, count: n }, w.own, beta)
  const offer = (): ParentOffer => ({ ref: { hostId: beta, target: { agentId: receiver, handlerGeneration: randomUUID(), providerGeneration: randomUUID() }, permissionId: randomUUID(), revision: 1 }, title: "Run query", summary: "", options: [], originCwd: "/", toolCallId: "call", kind: null, childId: receiver, box: "beta", messageId } as ParentOffer)
  const pushed = (offers: ParentOffer[]) => { w.offers.apply({ parentAgentId: sender, generation: randomUUID(), seq: ++offerSeq, offers, more: [] }) }
  const store = async (value: MessageItem) => assert.deepEqual(await w.exchange.store(value, RECEIVER), { state: "stored", reason: null })
  const inbox = async () => (await w.queues.inbox.list(sender)).map(entry => [entry.item.key.kind, entry.item.key.n])
  return { w, sender, item, offer, pushed, store, inbox }
}

test("a needs-approval notice is held while a prompt editor shows the sender, dropped once answered, and sent after the hold", async t => {
  const { w, sender, item, offer, pushed, store, inbox } = await approvals(t)
  w.pass.through = true
  w.editors.set(sender, 1)
  pushed([offer()])
  await store(item("approval", 1))
  await w.delivery.run()
  assert.equal(w.submits.length, 0)
  assert.deepEqual(await inbox(), [["approval", 1]])
  w.clock.now += APPROVAL_HOLD_MS - 1000
  await w.delivery.run()
  assert.equal(w.submits.length, 0)
  pushed([])
  w.clock.now += 2000
  await w.delivery.run()
  assert.equal(w.submits.length, 0)
  assert.deepEqual(await inbox(), [])
  pushed([offer()])
  const second = item("approval", 2)
  await store(second)
  await w.delivery.run()
  assert.equal(w.submits.length, 0)
  w.clock.now += APPROVAL_HOLD_MS
  await w.delivery.run()
  assert.deepEqual(w.submits.map(value => value.text), [approvalPrompt(second, RECEIVER)])
  assert.deepEqual(await inbox(), [])
})

test("a held notice does not block a later reply and is dropped when that reply is delivered", async t => {
  const { w, sender, item, offer, pushed, store, inbox } = await approvals(t)
  w.pass.through = true
  w.editors.set(sender, 1)
  pushed([offer()])
  await store(item("approval", 1))
  await w.delivery.run()
  assert.deepEqual(await inbox(), [["approval", 1]])
  const reply = item("reply", 1)
  await store(reply)
  await w.delivery.run()
  assert.deepEqual(w.submits.map(value => value.text), [replyPrompt(reply, RECEIVER)])
  assert.deepEqual(await inbox(), [])
  w.clock.now += APPROVAL_HOLD_MS
  await w.delivery.run()
  assert.equal(w.submits.length, 1)
})

test("without pass-through a notice is delivered at once", async t => {
  const { w, sender, item, store, inbox } = await approvals(t)
  w.editors.set(sender, 1)
  const notice = item("approval", 1)
  await store(notice)
  await w.delivery.run()
  assert.deepEqual(w.submits.map(value => value.text), [approvalPrompt(notice, RECEIVER)])
  assert.deepEqual(await inbox(), [])
})

test("an editor that cannot draw message prompts does not hold a notice", async t => {
  const { w, item, store, inbox } = await approvals(t)
  w.pass.through = true
  const notice = item("approval", 1)
  await store(notice)
  await w.delivery.run()
  assert.deepEqual(w.submits.map(value => value.text), [approvalPrompt(notice, RECEIVER)])
  assert.deepEqual(await inbox(), [])
})