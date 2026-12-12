import assert from "node:assert/strict"
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { createHostRole } from "../src/hosts/role.js"

async function temporary(t: { after(fn: () => Promise<void>): void }): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "agency-role-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test("enrolled hosts make the hub, the relay-owner marker makes a devbox even with hosts, and neither is standalone", async t => {
  const root = await temporary(t), hosts = { count: 0 }
  const role = createHostRole({ root, enrolled: async () => hosts.count })
  assert.equal(await role.role(), "standalone")
  hosts.count = 2
  assert.equal(await role.role(), "hub")
  await writeFile(join(root, "relay-owner.json"), JSON.stringify({ version: 1, at: new Date().toISOString() }), { mode: 0o600 })
  assert.equal(await role.marked(), true)
  assert.equal(await role.role(), "devbox")
  hosts.count = 0
  assert.equal(await role.role(), "devbox")
})

test("the marker is written on a relay owner only without enrolled hosts, and survives a new instance", async t => {
  const root = await temporary(t), hosts = { count: 1 }, file = join(root, "relay-owner.json")
  const role = createHostRole({ root, enrolled: async () => hosts.count })
  await role.markRelayOwner()
  assert.equal(await role.marked(), false)
  assert.equal(await role.role(), "hub")
  hosts.count = 0
  await role.markRelayOwner()
  await role.markRelayOwner()
  assert.equal(await role.marked(), true)
  assert.equal((await stat(file)).mode & 0o777, 0o600)
  const again = createHostRole({ root, enrolled: async () => 0 })
  assert.equal(await again.marked(), true)
  assert.equal(await again.role(), "devbox")
})