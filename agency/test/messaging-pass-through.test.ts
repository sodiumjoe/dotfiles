import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { permissionKey, type PermissionRef } from "../src/agent/permission-types.js"
import type { JsonObject } from "../src/agent/session-config.js"
import type { ChildOffer } from "../src/delegation/offers.js"
import type { ParentLink } from "../src/delegation/outbox.js"
import type { RemoteHost } from "../src/hosts/remote-rosters.js"
import { RequestError } from "../src/live/errors.js"
import { createMessageOffers } from "../src/messaging/pass-through.js"

const own = "f".repeat(64), beta = "b".repeat(64), gamma = "c".repeat(64)
const remote = (hostId: string, name: string): RemoteHost => ({ hostId, hostname: name + ".example", name, state: "online", since: null, handlerGeneration: null, agents: [], error: null })
const ref = (hostId: string, agentId: string): PermissionRef => ({ hostId, target: { agentId, handlerGeneration: randomUUID(), providerGeneration: randomUUID() }, permissionId: randomUUID(), revision: 1 })
const childOffer = (permission: PermissionRef): ChildOffer => ({ ref: permission, title: "Run it", summary: "pay test", options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }], originCwd: "/w", toolCallId: "call-1", kind: "execute" })
const row = (hostId: string, receiverAgentId: string, sender: ParentLink, messageId = randomUUID(), permission = ref(hostId, receiverAgentId)) => ({ messageId, sender, receiverAgentId, offer: childOffer(permission) })

function world(hosts: RemoteHost[], supported: Set<string>) {
  const answers = new Map<string, () => JsonObject>(), calls: string[] = [], changes: Array<{ senders: ParentLink[]; force: boolean }> = [], logs: Array<Record<string, unknown>> = []
  const generations = new Map<string, string>()
  const rows = (hostId: string, value: unknown[], omitted = 0) => answers.set(hostId, () => ({ state: "message-offers", handlerGeneration: generations.get(hostId) ?? "00000000-0000-4000-8000-000000000090", offers: structuredClone(value) as never, omitted }))
  const offers = createMessageOffers({ hostId: own, hosts: () => hosts, supports: hostId => supported.has(hostId), label: hostId => hostId === own ? "laptop" : hosts.find(value => value.hostId === hostId)?.name ?? hostId.slice(0, 12),
    name: async (_hostId, agentId) => agentId === named ? "hubble" : null, log: event => logs.push(event),
    request: async (hostId, payload) => { calls.push(hostId); assert.deepEqual(payload, { op: "message-offers" }); const answer = answers.get(hostId); if (!answer) throw new Error("UNSUPPORTED_CAPABILITY"); return answer() },
    changed: (senders, force) => changes.push({ senders: structuredClone(senders), force }) })
  return { offers, answers, rows, calls, changes, logs, generations }
}
const named = randomUUID()
const settle = async (offers: { tick(): void; read(hostId: string): Promise<void> }) => { offers.tick(); await new Promise(resolve => setTimeout(resolve, 30)) }

test("message offers are read from this host and from supported online hosts, and withdrawn when a host goes offline", async () => {
  const hosts = [remote(beta, "beta"), remote(gamma, "gamma")], senderA = { hostId: beta, agentId: randomUUID() }, senderB = { hostId: own, agentId: randomUUID() }
  const { offers, rows, calls, changes, logs, generations } = world(hosts, new Set([beta]))
  const local = row(own, named, senderA), far = row(beta, randomUUID(), senderB), ignored = row(gamma, randomUUID(), senderB)
  rows(own, [local]); rows(beta, [far], 3); rows(gamma, [ignored])
  await settle(offers)
  assert.deepEqual([...calls].sort(), [beta, own].sort())
  assert.deepEqual(offers.items(senderA), [{ key: permissionKey(local.offer.ref), hostId: own, messageId: local.messageId, offer: { ...local.offer, childId: named, box: "laptop", messageId: local.messageId, childName: "hubble" } }])
  assert.deepEqual(offers.items(senderB), [{ key: permissionKey(far.offer.ref), hostId: beta, messageId: far.messageId, offer: { ...far.offer, childId: far.receiverAgentId, box: "beta", messageId: far.messageId } }])
  assert.deepEqual(offers.senders().map(value => value.agentId).sort(), [senderA.agentId, senderB.agentId].sort())
  assert.deepEqual(logs, [{ type: "message_offers_omitted", hostId: beta, omitted: 3 }])
  assert.ok(changes.every(change => change.force))
  changes.length = 0
  await offers.read(beta)
  assert.deepEqual(changes, [{ senders: [senderB], force: false }])
  generations.set(beta, randomUUID())
  await offers.read(beta)
  assert.deepEqual(changes.at(-1), { senders: [senderB], force: true })
  const original = hosts[0]!
  hosts[0] = { ...original, state: "offline" }
  calls.length = 0
  await offers.read(beta)
  assert.deepEqual(calls, [])
  assert.deepEqual(offers.items(senderB), [])
  assert.deepEqual(changes.at(-1)!.senders, [senderB])
  await settle(offers)
  assert.deepEqual(calls, [own])
  assert.equal(offers.items(senderA).length, 1)
  rows(beta, [{ ...far, offer: { ...far.offer, title: "again" } }])
  hosts[0] = original
  await offers.read(beta)
  assert.equal(offers.items(senderB).length, 1)
  assert.equal(offers.items(senderB)[0]!.offer.title, "again")
})

test("a host that answers UNSUPPORTED_CAPABILITY is cleared and any other error keeps the last answer", async () => {
  const hosts = [remote(beta, "beta")], sender = { hostId: own, agentId: randomUUID() }
  const { offers, answers, rows } = world(hosts, new Set([beta]))
  const far = row(beta, randomUUID(), sender)
  rows(beta, [far])
  await offers.read(beta)
  assert.equal(offers.items(sender).length, 1)
  answers.set(beta, () => { throw new RequestError("UNAVAILABLE", "beta did not answer in time") })
  await offers.read(beta)
  assert.equal(offers.items(sender).length, 1)
  answers.set(beta, () => { throw new RequestError("FAILED", "UNSUPPORTED_CAPABILITY") })
  await offers.read(beta)
  assert.equal(offers.items(sender).length, 1)
  answers.delete(beta)
  await offers.read(beta)
  assert.deepEqual(offers.items(sender), [])
  assert.deepEqual(offers.senders(), [])
})

test("an offer whose ref is on another host or targets another agent is dropped", async () => {
  const hosts = [remote(beta, "beta")], sender = { hostId: own, agentId: randomUUID() }, receiver = randomUUID()
  const { offers, rows } = world(hosts, new Set([beta]))
  const kept = row(beta, receiver, sender)
  rows(beta, [row(beta, receiver, sender, randomUUID(), ref(gamma, receiver)), row(beta, receiver, sender, randomUUID(), ref(beta, randomUUID())), { ...row(beta, receiver, sender), messageId: "x" }, { ...row(beta, receiver, sender), sender: { hostId: "nope", agentId: sender.agentId } }, { ...row(beta, receiver, sender), offer: { ...kept.offer, ref: ref(beta, receiver), title: 5 } }, null, kept])
  await offers.read(beta)
  assert.deepEqual(offers.items(sender).map(item => item.key), [permissionKey(kept.offer.ref)])
  assert.deepEqual(offers.senders(), [sender])
})