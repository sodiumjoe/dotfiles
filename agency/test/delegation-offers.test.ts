import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import type { PermissionOffer } from "../src/agent/permission-types.js"
import { SET_BYTES, SUMMARY_BYTES, boundSet, parseOfferSet, parseParentOffer, reduceOffer, type ParentOffer } from "../src/delegation/offers.js"
import { RequestError } from "../src/live/errors.js"

const hash = "a".repeat(64)
const offer = (subject: Record<string, unknown>, extra: Partial<PermissionOffer> = {}): PermissionOffer => ({
  ref: { hostId: hash, target: { agentId: randomUUID(), handlerGeneration: randomUUID(), providerGeneration: randomUUID() }, permissionId: randomUUID(), revision: 1 },
  title: "Run it",
  subject: subject as never,
  options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
  originCwd: "/work",
  toolCallId: "call-1",
  ...extra,
})
const parentOffer = (childId: string, box: string, size = 4096): ParentOffer => ({ ...reduceOffer(offer({ kind: "edit", content: [{ type: "diff", path: "/a", newText: "x".repeat(size) }] })), childId, box })

test("a Bash-style subject keeps its command", () => {
  const reduced = reduceOffer(offer({ kind: "execute", rawInput: { command: "ls -la" } }))
  assert.equal(reduced.summary, "ls -la")
  assert.equal(reduced.kind, "execute")
})

test("a huge edit offer is reduced to a small one that keeps the path", () => {
  const options = Array.from({ length: 128 }, (_, index) => ({ optionId: "o" + index, name: "n".repeat(10000), kind: "allow_once" }))
  const reduced = reduceOffer(offer({ kind: "edit", locations: [{ path: "/work/a.ts" }], content: [{ type: "diff", path: "/work/a.ts", oldText: "o", newText: "z".repeat(2 * 1024 * 1024) }] }, { title: "t".repeat(16384), options }))
  assert.ok(Buffer.byteLength(JSON.stringify(reduced)) < 48 * 1024)
  assert.ok(reduced.summary.startsWith("/work/a.ts\n"))
})

test("text content of a tool call joins the summary in order", () => {
  const reduced = reduceOffer(offer({ rawInput: { command: "c" }, locations: [{ path: "/p" }], content: [{ type: "content", content: { type: "text", text: "body" } }] }))
  assert.equal(reduced.summary, "c\n/p\nbody")
})

test("a subject with only a title has an empty summary and no kind", () => {
  const reduced = reduceOffer(offer({ title: "x" }))
  assert.equal(reduced.summary, "")
  assert.equal(reduced.kind, null)
})

test("a long multi-byte line is cut on a UTF-8 boundary", () => {
  const reduced = reduceOffer(offer({ rawInput: { command: "é".repeat(5000) } }))
  assert.ok(Buffer.byteLength(reduced.summary) <= SUMMARY_BYTES)
  assert.ok(reduced.summary.length > 0)
  assert.equal(Buffer.from(reduced.summary).toString("utf8"), reduced.summary)
  assert.ok(!reduced.summary.includes("�"))
})

test("boundSet keeps the first offers under the byte limit and counts the rest per child", () => {
  const offers = [...Array.from({ length: 50 }, () => parentOffer("child-a", "box-a")), ...Array.from({ length: 50 }, () => parentOffer("child-b", "box-b"))]
  const bounded = boundSet(offers)
  assert.ok(Buffer.byteLength(JSON.stringify(bounded.offers)) <= SET_BYTES)
  assert.ok(bounded.offers.length > 0 && bounded.offers.length < 100)
  assert.deepEqual(bounded.offers, offers.slice(0, bounded.offers.length))
  const left = 100 - bounded.offers.length
  assert.equal(bounded.more.reduce((total, entry) => total + entry.count, 0), left)
  assert.ok(bounded.more.every(entry => entry.count > 0))
})

test("boundSet omits children with nothing left out", () => {
  const offers = [parentOffer("child-a", "box-a", 10), parentOffer("child-b", "box-b", 10)]
  assert.deepEqual(boundSet(offers), { offers, more: [] })
})

test("parseParentOffer round-trips a reduced offer and rejects an extra key", () => {
  const value = { ...reduceOffer(offer({ kind: "execute", rawInput: { command: "ls" } })), childId: randomUUID(), box: "box-a" }
  assert.deepEqual(parseParentOffer(JSON.parse(JSON.stringify(value))), value)
  assert.throws(() => parseParentOffer({ ...value, extra: 1 }), (error: unknown) => error instanceof RequestError && error.code === "INVALID")
  assert.throws(() => parseParentOffer({ ...value, ref: { ...value.ref, extra: 1 } }), (error: unknown) => error instanceof RequestError && error.code === "INVALID")
})


test("a parent offer may carry a valid child name", () => {
  const value = { ...reduceOffer(offer({ kind: "execute", rawInput: { command: "ls" } })), childId: randomUUID(), box: "box-a" }
  assert.equal(parseParentOffer({ ...value, childName: "scout" }).childName, "scout")
  assert.equal("childName" in parseParentOffer(value), false)
  for (const childName of ["Bad", 5]) assert.throws(() => parseParentOffer({ ...value, childName }), (error: unknown) => error instanceof RequestError && error.code === "INVALID")
})

test("reduceOffer output always round-trips through parseParentOffer", () => {
  const options = Array.from({ length: 129 }, (_, index) => ({ optionId: "o" + index, name: "n\ud800" + index, kind: "allow_once", _meta: { big: "x".repeat(100000) } }))
  const odd = offer({ kind: "exec\ncute", rawInput: { command: "run\ud800" } }, { title: "title\udc00", options: [{ optionId: "bad\nid", name: "x", kind: "allow_once" }, { optionId: "x".repeat(300), name: "x", kind: "allow_once" }, ...options] as never, toolCallId: "c".repeat(400), originCwd: "/" + "d".repeat(6000) })
  const reduced = reduceOffer(odd)
  assert.equal(reduced.options.length, 128)
  assert.deepEqual(Object.keys(reduced.options[0]!), ["optionId", "name", "kind"])
  assert.equal(reduced.kind, null)
  assert.ok(reduced.title.isWellFormed() && reduced.summary.isWellFormed() && reduced.options.every(option => (option.name as string).isWellFormed()))
  const wrapped = { ...reduced, childId: randomUUID(), box: "b" }
  assert.deepEqual(parseParentOffer(JSON.parse(JSON.stringify(wrapped))), wrapped)
})

test("a parent offer and a more entry may carry a message ID", () => {
  const messageId = randomUUID(), refused = (error: unknown) => error instanceof RequestError && error.code === "INVALID"
  const value = { ...reduceOffer(offer({ kind: "execute", rawInput: { command: "ls" } })), childId: randomUUID(), box: "box-a" }
  assert.equal(parseParentOffer({ ...value, messageId }).messageId, messageId)
  assert.equal("messageId" in parseParentOffer(value), false)
  for (const bad of ["x", messageId.toUpperCase(), 5, null]) assert.throws(() => parseParentOffer({ ...value, messageId: bad }), refused)
  const plain = Array.from({ length: 60 }, () => parentOffer("child-a", "box-a")), carried = Array.from({ length: 10 }, () => ({ ...parentOffer("child-a", "box-a"), messageId }))
  const bounded = boundSet([...plain, ...carried])
  assert.ok(bounded.offers.length < 60 && bounded.offers.every(item => !("messageId" in item)))
  assert.deepEqual(bounded.more, [{ childId: "child-a", box: "box-a", count: 60 - bounded.offers.length }, { childId: "child-a", box: "box-a", count: 10, messageId }])
  const set = { parentAgentId: randomUUID(), generation: randomUUID(), seq: 1, offers: [{ ...value, messageId }], more: [{ childId: value.childId, box: "box-a", count: 2, messageId }, { childId: value.childId, box: "box-a", count: 1 }] }
  assert.deepEqual(parseOfferSet(JSON.parse(JSON.stringify(set))), set)
  assert.throws(() => parseOfferSet({ ...set, more: [{ childId: value.childId, box: "box-a", count: 2, messageId: "x" }] }), refused)
})