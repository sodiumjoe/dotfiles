import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { RequestError } from "../src/live/errors.js"
import { createNameStore, isName, NAME_RULE, parseConfirmedNames, parseName } from "../src/names/store.js"

const A = "00000000-0000-4000-8000-00000000000a", B = "00000000-0000-4000-8000-00000000000b"
async function fresh(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), "agency-names-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}
const invalid = (message: string) => (error: unknown) => error instanceof RequestError && error.code === "INVALID" && error.message === message

test("a name matches the herdr format", () => {
  for (const value of ["hubble", "a", "a" + "b".repeat(31), "x_1-y"]) assert.equal(isName(value), true, value)
  for (const value of ["Hubble", "1abc", "a" + "b".repeat(32), "", "hub ble", "hub.ble", randomUUID(), 5]) assert.equal(isName(value), false, String(value))
  assert.throws(() => parseName("Hubble"), invalid(NAME_RULE))
  assert.equal(parseName("hubble"), "hubble")
})

test("names survive a new store, a rename replaces the old name, and clearing removes it from both files", async t => {
  const root = await fresh(t), store = createNameStore(root)
  await store.set(A, "hubble")
  assert.deepEqual(await createNameStore(root).list(), new Map([[A, "hubble"]]))
  await store.set(A, "hubble2")
  assert.deepEqual(await store.list(), new Map([[A, "hubble2"]]))
  await store.confirm({ hostLabel: "climate", names: [{ agentId: A, name: "hubble2" }] })
  await store.set(A, null)
  assert.deepEqual(await store.list(), new Map())
  assert.deepEqual(await store.confirmed(), { hostLabel: "climate", names: [] })
})

test("an unreadable names file reads as empty and the next write replaces it", async t => {
  const root = await fresh(t), store = createNameStore(root)
  await mkdir(join(root, "names"), { recursive: true })
  await writeFile(join(root, "names", "local.json"), "{not json")
  assert.deepEqual(await store.list(), new Map())
  await store.set(B, "x")
  assert.deepEqual(await store.list(), new Map([[B, "x"]]))
  assert.equal((await stat(join(root, "names", "local.json"))).mode & 0o777, 0o600)
  assert.equal((await stat(join(root, "names"))).mode & 0o777, 0o700)
  await writeFile(join(root, "names", "local.json"), JSON.stringify({ version: 1, names: { [A]: "ok", "not-a-uuid": "fine", [B]: "Bad Name" } }))
  assert.deepEqual(await store.list(), new Map([[A, "ok"]]))
})

test("concurrent sets for different agents all land", async t => {
  const root = await fresh(t), store = createNameStore(root)
  const ids = Array.from({ length: 10 }, () => randomUUID())
  await Promise.all(ids.map((agentId, index) => store.set(agentId, "agent" + index)))
  assert.equal((await store.list()).size, 10)
})

test("a write by one store is seen by another at once, and an unchanged confirmation is not rewritten", async t => {
  const root = await fresh(t), first = createNameStore(root), second = createNameStore(root)
  await second.list()
  await first.set(A, "hubble")
  assert.deepEqual(await second.list(), new Map([[A, "hubble"]]))
  const value = { hostLabel: "climate", names: [{ agentId: A, name: "hubble" }] }
  await first.confirm(value)
  const before = (await stat(join(root, "names", "confirmed.json"))).mtimeMs
  await new Promise(resolve => setTimeout(resolve, 20))
  await first.confirm(value)
  assert.equal((await stat(join(root, "names", "confirmed.json"))).mtimeMs, before)
  assert.deepEqual(await second.confirmed(), value)
})

test("parseConfirmedNames accepts a null or short label and refuses bad entries", () => {
  const empty = { hostLabel: null, names: [] }
  assert.deepEqual(parseConfirmedNames(empty), empty)
  const one = { hostLabel: "climate", names: [{ agentId: A, name: "hubble" }] }
  assert.deepEqual(parseConfirmedNames(one), one)
  const bad = "invalid name confirmation"
  for (const value of [
    { hostLabel: "x".repeat(257), names: [] },
    { hostLabel: "x", names: [{ agentId: A, name: "Bad" }] },
    { hostLabel: "x", names: [{ agentId: "nope", name: "ok" }] },
    { hostLabel: "x", names: [{ agentId: A, name: "ok" }, { agentId: A, name: "other" }] },
    { hostLabel: "x", names: Array.from({ length: 4097 }, () => ({ agentId: randomUUID(), name: "ok" })) },
    { hostLabel: "x", names: [], extra: 1 },
    { hostLabel: "x", names: [{ agentId: A, name: "ok", extra: 1 }] },
    null,
  ]) assert.throws(() => parseConfirmedNames(value), invalid(bad))
})