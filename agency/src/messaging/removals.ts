import { join } from "node:path"
import { createJsonFiles } from "./files.js"
import { RETAIN_MS } from "./model.js"

export type Removals = { load(): Promise<void>; record(hostId: string): Promise<void>; readmit(hostIds: string[]): Promise<void>; list(): string[]; has(hostId: string): boolean }

const NAME = "removals"
const HOST_ID = /^[0-9a-f]{64}$/
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

export function createRemovals(root: string, now: () => number = Date.now): Removals {
  const files = createJsonFiles(join(root, "messages"), { sweep: false })
  let hosts: Record<string, string> = {}
  const read = async (): Promise<Record<string, string>> => {
    const value = await files.read<unknown>(NAME), found: Record<string, string> = {}
    if (object(value) && value.version === 1 && object(value.hosts)) for (const [hostId, at] of Object.entries(value.hosts)) if (HOST_ID.test(hostId) && typeof at === "string") found[hostId] = at
    return found
  }
  const fresh = (value: Record<string, string>): Record<string, string> => {
    const time = now()
    return Object.fromEntries(Object.entries(value).filter(([, at]) => { const stamp = Date.parse(at); return !Number.isNaN(stamp) && time - stamp <= RETAIN_MS }))
  }
  return {
    load: () => files.queued(NAME, async () => {
      const stored = await read(), kept = fresh(stored)
      if (Object.keys(kept).length !== Object.keys(stored).length) await files.write(NAME, { version: 1, hosts: kept })
      hosts = kept
    }),
    record: hostId => files.queued(NAME, async () => {
      if (!HOST_ID.test(hostId)) throw new Error("invalid host ID")
      const kept = fresh({ ...await read(), [hostId]: new Date(now()).toISOString() })
      await files.write(NAME, { version: 1, hosts: kept })
      hosts = kept
    }),
    readmit: hostIds => files.queued(NAME, async () => {
      const stored = await read(), kept = fresh(Object.fromEntries(Object.entries(stored).filter(([hostId]) => !hostIds.includes(hostId))))
      if (Object.keys(kept).length !== Object.keys(stored).length) await files.write(NAME, { version: 1, hosts: kept })
      hosts = kept
    }),
    list: () => Object.entries(hosts).sort(([a, x], [b, y]) => Date.parse(x) - Date.parse(y) || (a < b ? -1 : 1)).map(([hostId]) => hostId),
    has: hostId => Object.hasOwn(hosts, hostId),
  }
}