import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import type { PermissionClient } from "../src/acp/permissions.js"
import { createLiveRouter } from "../src/acp/live-router.js"
import type { PermissionRef } from "../src/agent/permission-types.js"
import type { JsonObject } from "../src/agent/session-config.js"
import type { AgentTuple } from "../src/agent/types.js"
import { createOfferStore, type OfferStore } from "../src/delegation/offer-store.js"
import type { OfferSet, ParentOffer } from "../src/delegation/offers.js"
import type { ParentLink } from "../src/delegation/outbox.js"
import type { LiveCore } from "../src/live/core.js"

const own = "c".repeat(64), box = "b".repeat(64), handlerGeneration = randomUUID(), laptopGeneration = randomUUID(), capable = { _meta: { agency: { childPermissions: true } } }
const ref = (childId: string): PermissionRef => ({ hostId: box, target: { agentId: childId, handlerGeneration: randomUUID(), providerGeneration: randomUUID() }, permissionId: randomUUID(), revision: 1 })
const offer = (childId: string): ParentOffer => ({ ref: ref(childId), title: "Run it", summary: "ls", options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }], originCwd: "/work", toolCallId: "call-1", kind: "execute", childId, box })
let seq = 0
const set = (parentAgentId: string, offers: ParentOffer[]): OfferSet => ({ parentAgentId, generation: laptopGeneration, seq: ++seq, offers, more: [] })

function stubCore(agents: string[], clients: PermissionClient[]): LiveCore {
  const tuple = (agentId: string): AgentTuple => ({ agentId, handlerGeneration, providerGeneration: agentId })
  return {
    handlerGeneration,
    acpCapabilities: async () => ({}),
    agents: async () => agents.map(agentId => ({ agentId, cwd: "/work" })),
    restore: async (agentId: string) => ({ live: tuple(agentId) }),
    observe: async () => ({ close() {}, backendId: "codex", native: { result: {}, capabilities: {}, configuration: { configOptions: [], models: null, modes: null, availableCommands: [], revision: 0 } }, snapshot: { events: [], currentTurn: null, firstSeq: 0, lastSeq: 0, historyTruncated: false } }),
    attachEditor() {}, detachEditor() {}, detachPermissions() {},
    attachPermissions: async (_target: AgentTuple, client: PermissionClient) => { clients.push(client) },
    isLive: () => true, failed() {}, permissionDecision: async () => false,
  } as unknown as LiveCore
}

async function editor(input: { offers: OfferStore; agents: string[]; capable: boolean; messages?: boolean; decided?: Array<[ParentLink, PermissionRef, string]> }) {
  const frames: JsonObject[] = [], clients: PermissionClient[] = []
  let next = 0
  const router = createLiveRouter({ core: stubCore(input.agents, clients), connectionId: randomUUID(), send: frame => frames.push(frame), hostId: own, offers: input.offers,
    decideChild: async (parent, decided, optionId) => { input.decided?.push([parent, decided, optionId]); return { state: "decided", outcome: "applied", optionId } } })
  const request = async (method: string, params: JsonObject): Promise<JsonObject> => {
    const requestId = ++next
    await router.receive({ jsonrpc: "2.0", id: requestId, method, params })
    return frames.find(frame => frame.id === requestId)!
  }
  const capabilities = input.messages ? { _meta: { agency: { childPermissions: true, messagePermissions: true } } } : capable
  await request("initialize", { protocolVersion: 1, ...(input.capable ? { clientCapabilities: capabilities } : {}) })
  for (const agentId of input.agents) await request("session/load", { sessionId: "agency:" + agentId, cwd: "/work", mcpServers: [] })
  const pushes = (): JsonObject[] => frames.filter(frame => frame.method === "agency/child_permissions").map(frame => frame.params as JsonObject)
  return { router, request, pushes, clients }
}

test("a prompt-capable editor receives its parent's child offers on attach and on change", async () => {
  const offers = createOfferStore(), parent = randomUUID(), other = randomUUID(), child = randomUUID(), first = offer(child), second = offer(child)
  offers.apply(set(parent, [first]))
  const e = await editor({ offers, agents: [parent], capable: true })
  assert.equal(e.clients[0]!.prompts, true)
  assert.deepEqual(e.pushes(), [{ sessionId: "agency:" + parent, binding: { agentId: parent, handlerGeneration, providerGeneration: parent }, offers: [first], more: [], reason: null }])
  offers.apply({ ...set(parent, [second]), more: [{ childId: child, box, count: 2 }] })
  offers.apply(set(other, [offer(randomUUID())]))
  assert.equal(e.pushes().length, 2)
  assert.deepEqual(e.pushes()[1], { sessionId: "agency:" + parent, binding: { agentId: parent, handlerGeneration, providerGeneration: parent }, offers: [second], more: [{ childId: child, box, count: 2 }], reason: null })
  e.router.close()
  offers.apply(set(parent, []))
  assert.equal(e.pushes().length, 2)
})

test("an editor that did not declare the capability receives no child offers", async () => {
  const offers = createOfferStore(), parent = randomUUID()
  offers.apply(set(parent, [offer(randomUUID())]))
  const e = await editor({ offers, agents: [parent], capable: false })
  offers.apply(set(parent, [offer(randomUUID())]))
  offers.clear("withdrawn: lost connection to the laptop")
  assert.deepEqual(e.pushes(), [])
  assert.equal(e.clients[0]!.prompts, false)
})

test("child_decide uses the binding's agent and refuses another parent's ref", async () => {
  const offers = createOfferStore(), a = randomUUID(), b = randomUUID(), theirs = offer(randomUUID()), decided: Array<[ParentLink, PermissionRef, string]> = []
  offers.apply(set(a, [offer(randomUUID())]))
  offers.apply(set(b, [theirs]))
  const e = await editor({ offers, agents: [a], capable: true, decided })
  const reply = await e.request("agency/child_decide", { sessionId: "agency:" + a, ref: theirs.ref as unknown as JsonObject, optionId: "allow" })
  assert.deepEqual(reply.error, { code: -32000, message: "not your child", data: { agency: { code: "NOT_FOUND", message: "not your child" } } })
  assert.deepEqual(decided, [])
})

test("child_decide on a withdrawn ref of this parent's child says answered elsewhere or withdrawn", async () => {
  const offers = createOfferStore(), parent = randomUUID(), withdrawn = offer(randomUUID()), decided: Array<[ParentLink, PermissionRef, string]> = []
  offers.apply(set(parent, [withdrawn]))
  offers.apply(set(parent, []))
  const e = await editor({ offers, agents: [parent], capable: true, decided })
  const reply = await e.request("agency/child_decide", { sessionId: "agency:" + parent, ref: withdrawn.ref as unknown as JsonObject, optionId: "allow" })
  assert.deepEqual(reply.error, { code: -32000, message: "answered elsewhere or withdrawn", data: { agency: { code: "INVALID", message: "answered elsewhere or withdrawn" } } })
  assert.deepEqual(decided, [])
})

test("child_decide forwards an offered ref and returns the outcome", async () => {
  const offers = createOfferStore(), parent = randomUUID(), held = offer(randomUUID()), decided: Array<[ParentLink, PermissionRef, string]> = []
  offers.apply(set(parent, [held]))
  const e = await editor({ offers, agents: [parent], capable: true, decided })
  const reply = await e.request("agency/child_decide", { sessionId: "agency:" + parent, ref: held.ref as unknown as JsonObject, optionId: "allow" })
  assert.deepEqual(reply.result, { state: "decided", outcome: "applied", optionId: "allow" })
  assert.deepEqual(decided, [[{ hostId: own, agentId: parent }, held.ref, "allow"]])
})

test("message offers reach only editors that declared message permissions", async () => {
  const offers = createOfferStore(), parent = randomUUID(), child = randomUUID(), receiver = randomUUID(), messageId = randomUUID(), decided: Array<[ParentLink, PermissionRef, string]> = []
  const held = offer(child), message: ParentOffer = { ...offer(receiver), childName: "hubble", messageId }
  const plain = { childId: child, box, count: 2 }, extra = { childId: receiver, box, count: 3, messageId }
  offers.apply({ ...set(parent, [held, message]), more: [plain, extra] })
  const binding = { agentId: parent, handlerGeneration, providerGeneration: parent }
  const children = await editor({ offers, agents: [parent], capable: true })
  assert.deepEqual(children.pushes(), [{ sessionId: "agency:" + parent, binding, offers: [held], more: [plain], reason: null }])
  const both = await editor({ offers, agents: [parent], capable: true, messages: true, decided })
  assert.deepEqual(both.pushes(), [{ sessionId: "agency:" + parent, binding, offers: [held, message], more: [plain, extra], reason: null }])
  const reply = await both.request("agency/child_decide", { sessionId: "agency:" + parent, ref: message.ref as unknown as JsonObject, optionId: "allow" })
  assert.deepEqual(reply.result, { state: "decided", outcome: "applied", optionId: "allow" })
  assert.deepEqual(decided, [[{ hostId: own, agentId: parent }, message.ref, "allow"]])
  children.router.close(); both.router.close()
})

test("clearing the store sends the reason to bound editors", async () => {
  const offers = createOfferStore(), parent = randomUUID()
  offers.apply(set(parent, [offer(randomUUID())]))
  const e = await editor({ offers, agents: [parent], capable: true })
  offers.clear("withdrawn: lost connection to the laptop")
  assert.deepEqual(e.pushes().at(-1), { sessionId: "agency:" + parent, binding: { agentId: parent, handlerGeneration, providerGeneration: parent }, offers: [], more: [], reason: "withdrawn: lost connection to the laptop" })
})

test("an editor declares message permissions only with a true messagePermissions flag", async () => {
  const declared = async (agency: unknown): Promise<[boolean | undefined, boolean | undefined]> => {
    const clients: PermissionClient[] = [], frames: JsonObject[] = [], agentId = randomUUID()
    const router = createLiveRouter({ core: stubCore([agentId], clients), connectionId: randomUUID(), send: frame => frames.push(frame) })
    await router.receive({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: { _meta: { agency } } } as JsonObject })
    await router.receive({ jsonrpc: "2.0", id: 2, method: "session/load", params: { sessionId: "agency:" + agentId, cwd: "/work", mcpServers: [] } })
    router.close()
    return [clients[0]!.prompts, clients[0]!.messages]
  }
  assert.deepEqual(await declared({ childPermissions: true, messagePermissions: true }), [true, true])
  assert.deepEqual(await declared({ childPermissions: true }), [true, false])
  assert.deepEqual(await declared({ childPermissions: true, messagePermissions: "yes" }), [true, false])
  assert.deepEqual(await declared("yes"), [false, false])
})