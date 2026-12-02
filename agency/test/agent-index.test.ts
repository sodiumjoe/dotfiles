import assert from "node:assert/strict"
import test from "node:test"
import { chmod, mkdtemp, rm, writeFile, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAgentIndex, type IndexEntry } from "../src/agent/agent-index.js"

const entry = (agentId: string): IndexEntry => ({ version: 1, agentId, backendId: "codex-acp", nativeSessionId: "s-" + agentId, cwd: "/work", createdAt: "2026-11-14T00:00:00.000Z", origin: "new" })

test("the index writes each agent once and lists valid entries", async t => {
  const root = await mkdtemp(join(tmpdir(), "agency-index-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const index = createAgentIndex(root)
  assert.equal(await index.migrated(), false)
  assert.equal(await index.ensure(entry("11111111-1111-4111-8111-111111111111")), true)
  assert.equal(await index.ensure({ ...entry("11111111-1111-4111-8111-111111111111"), cwd: "/changed" }), false)
  await writeFile(join(root, "agents", "index", "broken.json"), "{not json")
  assert.deepEqual((await index.list()).map(value => [value.agentId, value.cwd]), [["11111111-1111-4111-8111-111111111111", "/work"]])
  await index.remove("11111111-1111-4111-8111-111111111111")
  assert.deepEqual(await index.list(), [])
  await index.markMigrated()
  assert.equal(await index.migrated(), true)
  assert.deepEqual(await index.list(), [])
})

test("concurrent first writes of the same agent produce exactly one entry", async t => {
  const root = await mkdtemp(join(tmpdir(), "agency-index-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const index = createAgentIndex(root), id = "44444444-4444-4444-8444-444444444444"
  const results = await Promise.all([index.ensure(entry(id)), index.ensure(entry(id)), index.ensure(entry(id))])
  assert.deepEqual(results.sort(), [false, false, true])
  assert.equal((await index.list()).length, 1)
})

test("has reports an indexed agent, a missing one, and rethrows other errors", { skip: process.getuid?.() === 0 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "agency-index-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const index = createAgentIndex(root), id = "55555555-5555-4555-8555-555555555555", other = "66666666-6666-4666-8666-666666666666"
  assert.equal(await index.has(id), false)
  await index.ensure(entry(id))
  assert.equal(await index.has(id), true)
  assert.equal(await index.has(other), false)
  const dir = join(root, "agents", "index")
  await chmod(dir, 0o000)
  try { await assert.rejects(index.has(id), { code: "EACCES" }) } finally { await chmod(dir, 0o700) }
})