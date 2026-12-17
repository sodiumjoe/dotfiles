import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { createFocusTimes } from "../src/live/focus-times.js"

const A = "00000000-0000-4000-8000-00000000000a", B = "00000000-0000-4000-8000-00000000000b"
const AT = Date.parse("2026-12-16T10:00:00.000Z"), LATER = AT + 60000
async function fresh(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), "agency-focus-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}
const file = (root: string) => join(root, "focus", "last-focused.json")
const settle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

test("touch records the time and survives reopening", async t => {
  const root = await fresh(t), store = await createFocusTimes({ root, now: () => AT })
  store.touch([A])
  assert.equal(store.get(A), "2026-12-16T10:00:00.000Z")
  await store.close()
  assert.equal((await createFocusTimes({ root })).get(A), "2026-12-16T10:00:00.000Z")
  assert.deepEqual(JSON.parse(await readFile(file(root), "utf8")), { version: 1, agents: { [A]: "2026-12-16T10:00:00.000Z" } })
  assert.equal((await stat(join(root, "focus"))).mode & 0o777, 0o700)
  assert.equal((await stat(file(root))).mode & 0o777, 0o600)
})

test("forget removes an agent", async t => {
  const root = await fresh(t), store = await createFocusTimes({ root, now: () => AT })
  store.touch([A, B])
  store.forget(A)
  assert.equal(store.get(A), null)
  await store.close()
  const reopened = await createFocusTimes({ root })
  assert.deepEqual([reopened.get(A), reopened.get(B)], [null, "2026-12-16T10:00:00.000Z"])
})

test("a malformed file loads as empty", async t => {
  const root = await fresh(t)
  await mkdir(join(root, "focus"), { recursive: true })
  for (const text of ["{not json", "null", JSON.stringify({ version: 2, agents: { [A]: "2026-12-16T10:00:00.000Z" } }), JSON.stringify({ version: 1, agents: [] }), JSON.stringify({ version: 1, agents: { [A]: 5, [B]: "not a time" } })]) {
    await writeFile(file(root), text)
    const store = await createFocusTimes({ root })
    assert.deepEqual([store.get(A), store.get(B)], [null, null], text)
  }
})

test("unknown agents are pruned on load", async t => {
  const root = await fresh(t), store = await createFocusTimes({ root, now: () => AT })
  store.touch([A, B])
  await store.close()
  const reopened = await createFocusTimes({ root, known: agentId => agentId === B })
  assert.deepEqual([reopened.get(A), reopened.get(B)], [null, "2026-12-16T10:00:00.000Z"])
})

test("writes are debounced", async t => {
  const root = await fresh(t)
  let now = AT
  const store = await createFocusTimes({ root, now: () => now, delayMs: 100 })
  store.touch([A])
  now = LATER
  store.touch([B])
  await assert.rejects(stat(file(root)))
  await settle(250)
  assert.deepEqual(JSON.parse(await readFile(file(root), "utf8")).agents, { [A]: "2026-12-16T10:00:00.000Z", [B]: "2026-12-16T10:01:00.000Z" })
  await store.close()
})

test("flush writes now and leaves the store recording", async t => {
  const root = await fresh(t)
  let now = AT
  const store = await createFocusTimes({ root, now: () => now })
  store.touch([A])
  await store.flush()
  assert.equal(JSON.parse(await readFile(file(root), "utf8")).agents[A], "2026-12-16T10:00:00.000Z")
  now = LATER
  store.touch([A])
  await store.close()
  assert.equal((await createFocusTimes({ root })).get(A), "2026-12-16T10:01:00.000Z")
})

test("touch after close does nothing and leaves no timer", async t => {
  const root = await fresh(t), store = await createFocusTimes({ root, now: () => AT, delayMs: 20 })
  store.touch([A])
  await store.close()
  store.touch([B])
  store.forget(A)
  await settle(100)
  assert.deepEqual([store.get(A), store.get(B)], ["2026-12-16T10:00:00.000Z", null])
  assert.deepEqual(JSON.parse(await readFile(file(root), "utf8")).agents, { [A]: "2026-12-16T10:00:00.000Z" })
  const module = new URL("../src/live/focus-times.js", import.meta.url).href
  const script = `const { createFocusTimes } = await import(${JSON.stringify(module)}); const store = await createFocusTimes({ root: ${JSON.stringify(join(root, "child"))}, delayMs: 600000 }); store.touch([${JSON.stringify(A)}])`
  execFileSync(process.execPath, ["--input-type=module", "-e", script], { timeout: 10000 })
})

test("a failed background write is reported and retried by the next flush", async t => {
  const root = await fresh(t), errors: unknown[] = []
  await writeFile(join(root, "focus"), "not a directory")
  const store = await createFocusTimes({ root, now: () => AT, delayMs: 20, failed: error => errors.push(error) })
  store.touch([A])
  await settle(100)
  assert.equal(errors.length, 1)
  assert.equal(store.get(A), "2026-12-16T10:00:00.000Z")
  await assert.rejects(store.close())
})