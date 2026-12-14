import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { fixtureBridgeSpawner } from "./fixtures/fixture-bridge.js"
import { delay, until } from "./control-support.js"
import { liveHandlerFixture } from "./live-support.js"
import { receivedRecord } from "./messaging-support.js"
import { connectBridge } from "../src/bridge/ssh.js"
import { permissionKey, type PermissionOffer } from "../src/agent/permission-types.js"
import type { JsonObject } from "../src/agent/session-config.js"
import { SET_BYTES } from "../src/delegation/offers.js"
import { unwrapReply } from "../src/delegation/reply.js"
import type { LiveCore } from "../src/live/core.js"
import { createAttribution, type MessageOfferRow } from "../src/messaging/attribution.js"
import type { Exchange } from "../src/messaging/exchange.js"
import { encodedBytes, shortId } from "../src/messaging/model.js"
import { answerMessageOp, messageOffersReply } from "../src/messaging/ops.js"
import { createRecords } from "../src/messaging/records.js"

type Turn = { role: string; text: string }
type Reply = { state: string; handlerGeneration: string; offers: MessageOfferRow[]; omitted: number }

async function pair(t: TestContext) {
  const f = await liveHandlerFixture(t)
  const record = await f.handler(), hostId = f.paths.hostKey, spawnBridge = await fixtureBridgeSpawner()
  const transport = await connectBridge({ hostId, hostname: "fixture" }, { action: "internal-runtime-bridge", requiredCapabilities: ["live-read", "live-wait"], processFactory: () => spawnBridge(process.execPath, [fileURLToPath(new URL("./fixtures/runtime-remote.js", import.meta.url)), JSON.stringify({ root: f.paths.runtimeRoot, hostId, handlerGeneration: record.generation })], { stdio: ["pipe", "pipe", "pipe"] }) })
  t.after(() => transport.close())
  const call = async (op: string, payload: JsonObject = {}): Promise<JsonObject> => unwrapReply(await transport.request("live-request", { op, ...payload }, { timeoutMs: 10000 }))
  const start = async (): Promise<string> => {
    const agent = await f.start()
    await f.prompt(agent.agentId, "hello")
    return agent.agentId
  }
  const A = await start(), B = await start()
  const send = async (from: string, to: string, text: string): Promise<string> => {
    const result = await f.request({ op: "send", callerAgentId: from, target: to, text }) as { state: string; messageId: string }
    assert.equal(result.state, "accepted")
    return result.messageId
  }
  const prompts = async (agentId: string, messageId: string): Promise<string[]> => ((await f.transcript(agentId)) as { turns: Turn[] }).turns.filter(turn => turn.role === "user" && turn.text.startsWith(`[Agency message ${shortId(messageId)} `)).map(turn => turn.text)
  const replyTo = (agentId: string, messageId: string, head: string): Promise<string> => until(async () => (await prompts(agentId, messageId)).find(text => text.startsWith(`[Agency message ${shortId(messageId)} · ${head} ·`)), 30000)
  const offers = async (): Promise<Reply> => await call("message-offers") as unknown as Reply
  const pending = (): Promise<PermissionOffer[]> => until(async () => {
    const reply = await call("permissions") as unknown as { snapshot: { pending: PermissionOffer[] } }
    return reply.snapshot.pending.length > 0 ? reply.snapshot.pending : undefined
  }, 15000)
  const decide = (offer: PermissionOffer) => call("decide", { ref: offer.ref as unknown as JsonObject, optionId: "allow-once" })
  const messages = async (agentId: string, messageId: string): Promise<string[]> => ((await f.request({ op: "messages", callerAgentId: agentId })) as unknown as { messages: Array<{ messageId: string; state: string }> }).messages.filter(row => row.messageId === messageId).map(row => row.state)
  const idle = (agentId: string) => until(async () => (await f.agents()).find(row => row.agentId === agentId)?.live?.activity === "idle" ? true : undefined, 15000)
  return { f, A, B, send, prompts, replyTo, offers, pending, decide, messages, idle }
}

test("a prompt raised in the handling turn is attributed to the message and listed by message-offers, and an editor prompt's is not", { timeout: 120000 }, async t => {
  const w = await pair(t)
  const M = await w.send(w.A, w.B, "permission")
  const listed = await until(async () => { const reply = await w.offers(); return reply.offers.length > 0 ? reply : undefined }, 15000)
  assert.equal(listed.state, "message-offers")
  assert.equal(listed.handlerGeneration, (await w.f.handler()).generation)
  assert.equal(listed.omitted, 0)
  assert.deepEqual(listed.offers.map(row => [row.messageId, row.sender, row.receiverAgentId]), [[M, { hostId: w.f.paths.hostKey, agentId: w.A }, w.B]])
  const [raised] = await w.pending()
  assert.deepEqual(listed.offers[0]!.offer.ref, raised!.ref)
  await w.decide(raised!)
  await w.replyTo(w.A, M, "final reply 1")
  await w.idle(w.B)
  assert.deepEqual((await w.offers()).offers, [])
  const own = w.f.prompt(w.B, "permission")
  const [editor] = await w.pending()
  await delay(500)
  assert.deepEqual((await w.offers()).offers, [])
  await w.decide(editor!)
  assert.equal((await own).text, "answer:permission")
  assert.deepEqual((await w.offers()).offers, [])
  await w.f.verifyZeroSurvivors()
})

test("the sender gets one needs-approval notice per new attributed prompt", { timeout: 120000 }, async t => {
  const w = await pair(t)
  const M = await w.send(w.A, w.B, "permission")
  const notice = await w.replyTo(w.A, M, "needs approval")
  assert.match(notice, new RegExp(`^\\[Agency message ${shortId(M)} · needs approval · from ${shortId(w.B)} · ([^\\]]+)\\]\\nThe receiver of this message is waiting for 1 permission approval on \\1, so its turn cannot finish\\.`))
  assert.deepEqual(await w.messages(w.A, M), ["waiting for approval"])
  assert.deepEqual(await w.messages(w.B, M), ["waiting for approval"])
  const [raised] = await w.pending()
  await w.idle(w.A)
  await w.decide(raised!)
  const reply = await w.replyTo(w.A, M, "final reply 1")
  assert.match(reply, /\nanswer:permission\n/)
  assert.equal((await w.prompts(w.A, M)).length, 2)
  assert.deepEqual(await w.messages(w.A, M), [])
  await w.f.verifyZeroSurvivors()
})

function largeOffer(hostId: string, agentId: string, index: number): PermissionOffer {
  const ref = { hostId, target: { agentId, handlerGeneration: randomUUID(), providerGeneration: randomUUID() }, permissionId: randomUUID(), revision: index + 1 }
  return { ref, title: "t".repeat(2048), subject: { content: [{ type: "content", content: { type: "text", text: "x".repeat(8192) } }] }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }], originCwd: "/work", toolCallId: "call-" + index }
}

test("message-offers stays within the set limit and counts the rest", async t => {
  const root = await mkdtemp(join(tmpdir(), "agency-attribution-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const hostId = "f".repeat(64), receiver = randomUUID(), handlerGeneration = randomUUID()
  const pending = Array.from({ length: 300 }, (_, index) => largeOffer(hostId, receiver, index))
  const records = createRecords(root)
  const first = receivedRecord({ receiverAgentId: receiver, state: "working", handling: randomUUID(), attributed: pending.slice(0, 150).map(offer => permissionKey(offer.ref)) })
  const second = receivedRecord({ receiverAgentId: receiver, state: "open", attributed: pending.slice(150).map(offer => permissionKey(offer.ref)) })
  const closed = receivedRecord({ receiverAgentId: receiver, state: "closed", closedReason: "closed", attributed: pending.slice(0, 10).map(offer => permissionKey(offer.ref)) })
  for (const value of [first, second, closed]) await records.received.put(value)
  const core = { liveAgents: () => [], permissions: { snapshot: async () => ({ hostId, handlerGeneration, throughSeq: 1, pending, receipts: [] }) } } as unknown as LiveCore
  const attribution = createAttribution({ core, records, exchange: {} as Exchange })
  assert.equal(await attribution.pending(first.messageId), 150)
  assert.equal(await attribution.pending(second.messageId), 150)
  assert.equal(await attribution.pending(closed.messageId), 0)
  const reply = await answerMessageOp({ op: "message-offers" }, { outgoing: async () => ({}), store: async () => ({}), moved: async () => ({}), confirm: async () => ({}), offers: async () => messageOffersReply(await attribution.offers()) }, { source: "local" } as never)
  assert.equal(reply.ok, true)
  const result = (reply as unknown as { result: Reply }).result
  assert.equal(result.state, "message-offers")
  assert.equal(result.handlerGeneration, handlerGeneration)
  assert.ok(result.offers.length > 0)
  assert.ok(encodedBytes(result.offers) <= SET_BYTES)
  assert.ok(result.omitted > 0)
  assert.equal(result.offers.length + result.omitted, 300)
  assert.deepEqual(result.offers.map(row => row.offer.ref), pending.slice(0, result.offers.length).map(offer => offer.ref))
  assert.ok(result.offers.every(row => row.messageId === first.messageId && row.receiverAgentId === receiver && row.sender.agentId === first.sender.agentId))
  assert.ok(result.offers.every(row => Buffer.byteLength(row.offer.title) <= 1024 && Buffer.byteLength(row.offer.summary) <= 4096))
})