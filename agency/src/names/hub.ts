import { randomUUID } from "node:crypto"
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { RemoteHost } from "../hosts/remote-rosters.js"
import { RequestError } from "../live/errors.js"
import { BAD_TARGET, isName, parseName, type ConfirmedNames, type NameStore } from "./store.js"

export type AgentAddress = { agentId: string; hostId: string; host: string; name: string | null }
export type IndexAgent = { agentId: string; name: string | null; live: boolean }
export type IndexAnswer = { handlerGeneration: string; agents: IndexAgent[] }
export type LabelledHost = { hostId: string; hostname: string; name: string | null }
export type NameHub = {
  load(): Promise<void>
  record(hostId: string, answer: IndexAnswer | "unsupported", requestedAt: number): Promise<void>
  claim(hostId: string, agentId: string, name: string | null): Promise<AgentAddress>
  resolve(target: string): Promise<AgentAddress>
  confirmed(hostId: string): Promise<ConfirmedNames>
  names(hostId: string): ReadonlyMap<string, string>
  supports(hostId: string): boolean
  childName(boxId: string, childId: string, parentHostId: string): string | null
  decorate(hosts: RemoteHost[]): RemoteHost[]
  retain(hostIds: ReadonlySet<string>): Promise<void>
}

export const RESERVATION_MS = 300000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, HOST_ID = /^[0-9a-f]{64}$/, LABEL_BYTES = 256

type Reservation = { agentId: string; name: string | null; at: string }
type Cache = { version: 1; hostId: string; label: string; supported: boolean; handlerGeneration: string | null; readAt: string | null; agents: IndexAgent[]; reserved: Reservation[] }
type Holder = { agentId: string; hostId: string; host: string; name: string }

export function hostLabel(host: LabelledHost, hubHostId: string): string {
  if (host.hostId === hubHostId) return "laptop"
  if (host.name !== null && host.name !== "laptop") return host.name
  return host.hostname.split(".")[0]!
}

export function parseAddress(value: unknown): AgentAddress {
  const invalid = (): never => { throw new RequestError("FAILED", "the laptop sent an invalid reply") }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid()
  const record = value as Record<string, unknown>, { agentId, hostId, host, name } = record
  if (Object.keys(record).length !== 4 || !["agentId", "hostId", "host", "name"].every(key => Object.hasOwn(record, key))) return invalid()
  if (typeof agentId !== "string" || !UUID.test(agentId) || typeof hostId !== "string" || !HOST_ID.test(hostId)) return invalid()
  if (typeof host !== "string" || host.length === 0 || Buffer.byteLength(host) > LABEL_BYTES || (name !== null && !isName(name))) return invalid()
  return { agentId, hostId, host, name: name as string | null }
}

const nullable = (value: unknown, check: (value: unknown) => boolean): boolean => value === null || check(value)
const isText = (value: unknown): value is string => typeof value === "string"
const isAgent = (value: unknown): value is IndexAgent => {
  const item = value as Record<string, unknown> | null
  return typeof item === "object" && item !== null && isText(item.agentId) && UUID.test(item.agentId) && nullable(item.name, isName) && typeof item.live === "boolean"
}
const isReservation = (value: unknown): value is Reservation => {
  const item = value as Record<string, unknown> | null
  return typeof item === "object" && item !== null && isText(item.agentId) && UUID.test(item.agentId) && nullable(item.name, isName) && isText(item.at) && !Number.isNaN(Date.parse(item.at))
}

function parseCache(value: unknown, hostId: string): Cache | null {
  if (typeof value !== "object" || value === null) return null
  const item = value as Record<string, unknown>
  if (item.version !== 1 || item.hostId !== hostId || !isText(item.label) || item.label.length === 0 || typeof item.supported !== "boolean") return null
  if (!nullable(item.handlerGeneration, isText) || !nullable(item.readAt, isText) || !Array.isArray(item.agents) || !Array.isArray(item.reserved)) return null
  if (!item.agents.every(isAgent) || !item.reserved.every(isReservation)) return null
  return { version: 1, hostId, label: item.label, supported: item.supported, handlerGeneration: item.handlerGeneration as string | null, readAt: item.readAt as string | null,
    agents: item.agents.map(agent => ({ agentId: agent.agentId, name: agent.name, live: agent.live })), reserved: item.reserved.map(entry => ({ agentId: entry.agentId, name: entry.name, at: entry.at })) }
}

function effective(cache: Cache | undefined): Map<string, string> {
  const result = new Map<string, string>()
  if (!cache?.supported) return result
  for (const agent of cache.agents) if (agent.name !== null) result.set(agent.agentId, agent.name)
  for (const entry of cache.reserved) if (entry.name === null) result.delete(entry.agentId); else result.set(entry.agentId, entry.name)
  return result
}

const unchanged = (stored: Cache | undefined, next: Cache): boolean => stored !== undefined && stored.label === next.label && stored.supported === next.supported &&
  stored.handlerGeneration === next.handlerGeneration && JSON.stringify(stored.agents) === JSON.stringify(next.agents) && JSON.stringify(stored.reserved) === JSON.stringify(next.reserved)
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0
const describe = (holder: Holder): string => "agent " + holder.agentId.slice(0, 8) + " on " + holder.host

export function createNameHub(input: { root: string; hostId: string; local: NameStore; hosts(): RemoteHost[]; ownLabel(): Promise<string>; now?(): number }): NameHub {
  const dir = join(input.root, "names", "hosts"), now = input.now ?? Date.now
  const caches = new Map<string, Cache>()
  let tail: Promise<unknown> = Promise.resolve()
  const queued = <T>(action: () => Promise<T>): Promise<T> => {
    const result = tail.then(action)
    tail = result.then(() => undefined, () => undefined)
    return result
  }
  const file = (hostId: string) => join(dir, hostId + ".json")
  const listed = (hostId: string) => input.hosts().find(host => host.hostId === hostId)
  const label = (hostId: string): string => {
    const host = listed(hostId)
    return host ? hostLabel(host, input.hostId) : caches.get(hostId)?.label ?? hostId.slice(0, 12)
  }
  const save = async (cache: Cache): Promise<void> => {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const temporary = join(dir, `.${cache.hostId}.${randomUUID()}.tmp`)
    try {
      await writeFile(temporary, JSON.stringify(cache), { mode: 0o600 })
      await rename(temporary, file(cache.hostId))
    } catch (error) {
      await rm(temporary, { force: true })
      throw error
    }
    caches.set(cache.hostId, cache)
  }
  const cacheOf = (hostId: string): Cache =>
    caches.get(hostId) ?? { version: 1, hostId, label: label(hostId), supported: true, handlerGeneration: null, readAt: null, agents: [], reserved: [] }
  const checkedHost = (hostId: string): string => {
    if (!HOST_ID.test(hostId)) throw new RequestError("INVALID", "invalid host ID")
    return hostId
  }
  async function holders(): Promise<Holder[]> {
    const ownLabel = await input.ownLabel(), result: Holder[] = []
    for (const [agentId, name] of await input.local.list()) result.push({ agentId, hostId: input.hostId, host: ownLabel, name })
    for (const [hostId, cache] of caches) if (hostId !== input.hostId) for (const [agentId, name] of effective(cache)) result.push({ agentId, hostId, host: label(hostId), name })
    return result.sort((a, b) => compare(a.host, b.host) || compare(a.agentId, b.agentId))
  }
  const namesOf = (hostId: string): Map<string, string> => hostId === input.hostId ? new Map() : effective(caches.get(hostId))
  const address = (holder: Holder): AgentAddress => ({ agentId: holder.agentId, hostId: holder.hostId, host: holder.host, name: holder.name })
  function olderHost(agentId: string): RemoteHost | undefined {
    return input.hosts().find(host => host.hostId !== input.hostId && (caches.get(host.hostId)?.supported === false || host.state === "outdated") && host.agents.some(row => row.agentId === agentId))
  }
  return {
    load: () => queued(async () => {
      let entries: string[]
      try { entries = await readdir(dir) } catch { entries = [] }
      caches.clear()
      for (const entry of entries) {
        const hostId = entry.slice(0, -".json".length)
        if (!entry.endsWith(".json") || !HOST_ID.test(hostId) || hostId === input.hostId) continue
        let cache: Cache | null
        try { cache = parseCache(JSON.parse(await readFile(join(dir, entry), "utf8")), hostId) } catch { cache = null }
        if (cache) caches.set(hostId, cache)
      }
    }),
    record: (hostId, answer, requestedAt) => queued(async () => {
      if (checkedHost(hostId) === input.hostId) return
      const base = { version: 1 as const, hostId, label: label(hostId), readAt: new Date(requestedAt).toISOString() }
      let next: Cache
      if (answer === "unsupported") next = { ...base, supported: false, handlerGeneration: null, agents: [], reserved: [] }
      else {
        const agents = answer.agents.map(agent => ({ agentId: agent.agentId, name: agent.name, live: agent.live }))
        const shown = new Map(agents.map(agent => [agent.agentId, agent.name]))
        const reserved = cacheOf(hostId).reserved.filter(entry => (shown.get(entry.agentId) ?? null) !== entry.name && requestedAt - Date.parse(entry.at) < RESERVATION_MS)
        next = { ...base, supported: true, handlerGeneration: answer.handlerGeneration, agents, reserved }
      }
      if (!unchanged(caches.get(hostId), next)) await save(next)
    }),
    claim: (hostId, agentId, name) => queued(async () => {
      if (!UUID.test(agentId)) throw new RequestError("INVALID", "invalid agent ID")
      const value = name === null ? null : parseName(name)
      const own = checkedHost(hostId) === input.hostId
      if (value !== null) {
        const holder = (await holders()).find(entry => entry.name === value && !(entry.hostId === hostId && entry.agentId === agentId))
        if (holder) throw new RequestError("INVALID", "the name " + value + " is taken by " + describe(holder))
      }
      if (own) {
        await input.local.set(agentId, value)
        return { agentId, hostId, host: await input.ownLabel(), name: value }
      }
      const cache = cacheOf(hostId)
      const reserved = [...cache.reserved.filter(entry => entry.agentId !== agentId), { agentId, name: value, at: new Date(now()).toISOString() }]
      await save({ ...cache, label: label(hostId), supported: true, reserved })
      return { agentId, hostId, host: label(hostId), name: value }
    }),
    async resolve(target) {
      if (isName(target)) {
        const matches = (await holders()).filter(holder => holder.name === target)
        if (matches.length === 0) throw new RequestError("NOT_FOUND", "no agent is named " + target)
        if (matches.length > 1) throw new RequestError("INVALID", "the name " + target + " is ambiguous: " + matches.map(describe).join(", "))
        return address(matches[0]!)
      }
      if (!UUID.test(target)) throw new RequestError("INVALID", BAD_TARGET)
      for (const [hostId, cache] of caches) {
        if (hostId === input.hostId || !cache.supported) continue
        if (cache.agents.some(agent => agent.agentId === target) || cache.reserved.some(entry => entry.agentId === target))
          return { agentId: target, hostId, host: label(hostId), name: effective(cache).get(target) ?? null }
      }
      const live = input.hosts().find(host => host.hostId !== input.hostId && host.state === "online" && caches.get(host.hostId)?.supported !== false && host.agents.some(row => row.agentId === target))
      if (live) return { agentId: target, hostId: live.hostId, host: label(live.hostId), name: null }
      const older = olderHost(target)
      if (older) throw new RequestError("UNAVAILABLE", "host " + label(older.hostId) + " runs an older build; update this devbox")
      throw new RequestError("NOT_FOUND", "agent " + target + " is not known on any host")
    },
    async confirmed(hostId) {
      const all = await holders(), count = new Map<string, number>()
      for (const holder of all) count.set(holder.name, (count.get(holder.name) ?? 0) + 1)
      const names = all.filter(holder => holder.hostId === hostId && count.get(holder.name) === 1).map(holder => ({ agentId: holder.agentId, name: holder.name })).sort((a, b) => compare(a.agentId, b.agentId))
      return { hostLabel: hostId === input.hostId ? await input.ownLabel() : label(hostId), names }
    },
    names: namesOf,
    supports: hostId => hostId === input.hostId || caches.get(hostId)?.supported === true,
    childName: (boxId, childId, parentHostId) => parentHostId === input.hostId || caches.get(parentHostId)?.supported === true ? namesOf(boxId).get(childId) ?? null : null,
    decorate: hosts => hosts.map(host => {
      const known = namesOf(host.hostId)
      return { ...host, agents: host.agents.map(row => ({ ...row, name: known.get(row.agentId) ?? null })) }
    }),
    retain: hostIds => queued(async () => {
      let entries: string[]
      try { entries = await readdir(dir) } catch { entries = [] }
      const gone = new Set([...caches.keys()].filter(hostId => !hostIds.has(hostId)))
      for (const entry of entries) {
        const hostId = entry.slice(0, -".json".length)
        if (entry.endsWith(".json") && HOST_ID.test(hostId) && !hostIds.has(hostId)) gone.add(hostId)
      }
      for (const hostId of gone) {
        await rm(file(hostId), { force: true })
        caches.delete(hostId)
      }
    }),
  }
}