import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import type { PermissionRef } from "../src/agent/permission-types.js"
import { createOfferStore } from "../src/delegation/offer-store.js"
import type { OfferSet, ParentOffer } from "../src/delegation/offers.js"

const box = "b".repeat(64)
const ref = (childId: string): PermissionRef => ({ hostId: box, target: { agentId: childId, handlerGeneration: randomUUID(), providerGeneration: randomUUID() }, permissionId: randomUUID(), revision: 1 })
const offer = (childId: string): ParentOffer => ({ ref: ref(childId), title: "Run it", summary: "ls", options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }], originCwd: "/work", toolCallId: "call-1", kind: "execute", childId, box })
const set = (parentAgentId: string, generation: string, seq: number, offers: ParentOffer[]): OfferSet => ({ parentAgentId, generation, seq, offers, more: [] })

test("a newer seq replaces the set and an older one is ignored", () => {
  const store = createOfferStore(), parent = randomUUID(), generation = randomUUID(), child = randomUUID()
  const first = offer(child), second = offer(child)
  assert.equal(store.apply(set(parent, generation, 5, [first])), true)
  assert.equal(store.apply(set(parent, generation, 7, [second])), true)
  assert.deepEqual(store.get(parent)!.offers, [second])
  assert.equal(store.apply(set(parent, generation, 6, [first])), false)
  assert.equal(store.apply(set(parent, generation, 7, [first])), false)
  assert.deepEqual(store.get(parent)!.offers, [second])
  assert.equal(store.get(randomUUID()), null)
})

test("a new generation replaces the set regardless of seq", () => {
  const store = createOfferStore(), parent = randomUUID(), child = randomUUID(), later = offer(child)
  store.apply(set(parent, randomUUID(), 50, [offer(child)]))
  assert.equal(store.apply(set(parent, randomUUID(), 1, [later])), true)
  assert.deepEqual(store.get(parent)!.offers, [later])
})

test("sets of different parents are kept apart", () => {
  const store = createOfferStore(), a = randomUUID(), b = randomUUID(), generation = randomUUID(), childA = randomUUID(), childB = randomUUID()
  store.apply(set(a, generation, 9, [offer(childA)]))
  assert.equal(store.apply(set(b, generation, 3, [offer(childB)])), true)
  assert.deepEqual([...store.children(a)], [childA])
  assert.deepEqual([...store.children(b)], [childB])
})

test("children are remembered after their offers leave the set", () => {
  const store = createOfferStore(), parent = randomUUID(), generation = randomUUID(), child = randomUUID(), counted = randomUUID()
  store.apply(set(parent, generation, 1, [offer(child)]))
  store.apply({ ...set(parent, generation, 2, []), more: [{ childId: counted, box, count: 3 }] })
  store.apply(set(parent, generation, 3, []))
  assert.deepEqual([...store.children(parent)].sort(), [child, counted].sort())
  assert.deepEqual([...store.children(randomUUID())], [])
})

test("has matches a ref by its permission key", () => {
  const store = createOfferStore(), parent = randomUUID(), child = randomUUID(), held = offer(child)
  store.apply(set(parent, randomUUID(), 1, [held]))
  assert.equal(store.has(parent, structuredClone(held.ref)), true)
  assert.equal(store.has(parent, { ...held.ref, revision: 2 }), false)
  assert.equal(store.has(parent, ref(child)), false)
  assert.equal(store.has(randomUUID(), held.ref), false)
})

test("clear empties every parent and tells watchers the reason", () => {
  const store = createOfferStore(), a = randomUUID(), b = randomUUID(), generation = randomUUID(), seen: Array<[string, string | null]> = []
  const stop = store.watch((parent, reason) => seen.push([parent, reason]))
  store.apply(set(a, generation, 1, [offer(randomUUID())]))
  store.apply(set(b, generation, 2, [offer(randomUUID())]))
  assert.equal(store.apply(set(a, generation, 1, [])), false)
  assert.deepEqual(seen, [[a, null], [b, null]])
  store.clear("withdrawn: lost connection to the laptop")
  assert.deepEqual(seen.slice(2).sort(), [[a, "withdrawn: lost connection to the laptop"], [b, "withdrawn: lost connection to the laptop"]].sort())
  assert.deepEqual([store.get(a)?.offers ?? [], store.get(b)?.offers ?? []], [[], []])
  assert.equal(store.apply(set(a, generation, 3, [offer(randomUUID())])), true)
  stop()
  store.apply(set(a, generation, 4, []))
  assert.equal(seen.length, 5)
})