import { randomUUID } from "node:crypto"
import type { AgentIndex } from "../agent/agent-index.js"
import { RequestError } from "../live/errors.js"
import { liveErrorReply, REQUEST_PROTOCOL, type LiveReply } from "../live/protocol.js"
import type { JsonObject } from "../agent/session-config.js"
import type { HostEnrollment } from "../hosts/inventory.js"
import type { RemoteHost } from "../hosts/remote-rosters.js"
import { isName, parseConfirmedNames, type NameStore } from "./store.js"
import type { IndexAgent, IndexAnswer, NameHub } from "./hub.js"

export const NAME_OPS = ["index"]
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, AGENT_LIMIT = 65536

export async function answerIndex(payload: Record<string, unknown>, input: { handlerGeneration: string; index: AgentIndex; store: NameStore; live(): string[] }): Promise<LiveReply> {
  const requestId = randomUUID()
  try {
    const keys = Object.keys(payload)
    if (payload.op !== "index" || keys.some(key => key !== "op" && key !== "confirmed")) throw new RequestError("INVALID", "invalid index request")
    const confirmed = Object.hasOwn(payload, "confirmed") ? parseConfirmedNames(payload.confirmed) : null
    if (confirmed) await input.store.confirm(confirmed)
    const [entries, names] = [await input.index.list(), await input.store.list()], live = new Set(input.live())
    const ids = new Set([...entries.map(entry => entry.agentId), ...names.keys(), ...live])
    const agents: IndexAgent[] = [...ids].sort((a, b) => a < b ? -1 : a > b ? 1 : 0).map(agentId => ({ agentId, name: names.get(agentId) ?? null, live: live.has(agentId) }))
    return { protocol: REQUEST_PROTOCOL, requestId, ok: true, result: { state: "index", handlerGeneration: input.handlerGeneration, agents } as never }
  } catch (error) { return liveErrorReply({ requestId }, error) }
}

export function parseIndexAnswer(value: JsonObject): IndexAnswer {
  const invalid = (): never => { throw new Error("INVALID_HOST_REPLY") }
  const exact = (item: unknown, keys: string[]): Record<string, unknown> => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return invalid()
    const record = item as Record<string, unknown>
    if (Object.keys(record).length !== keys.length || !keys.every(key => Object.hasOwn(record, key))) return invalid()
    return record
  }
  const record = exact(value, ["state", "handlerGeneration", "agents"])
  if (record.state !== "index" || typeof record.handlerGeneration !== "string" || !UUID.test(record.handlerGeneration)) return invalid()
  if (!Array.isArray(record.agents) || record.agents.length > AGENT_LIMIT) return invalid()
  const seen = new Set<string>()
  const agents = record.agents.map(entry => {
    const item = exact(entry, ["agentId", "name", "live"])
    if (typeof item.agentId !== "string" || !UUID.test(item.agentId) || (item.name !== null && !isName(item.name)) || typeof item.live !== "boolean" || seen.has(item.agentId)) return invalid()
    seen.add(item.agentId)
    return { agentId: item.agentId, name: item.name as string | null, live: item.live }
  })
  return { handlerGeneration: record.handlerGeneration, agents }
}

type Log = (event: { type: string } & Record<string, unknown>) => void
export type NameSync = { changed(hostId: string): void; tick(): void; settled(): Promise<void> }
export type LaptopNames = { changed(hostId: string): void; tick(): void; forgotten(): Promise<void>; remotes(): RemoteHost[]; childName(boxId: string, childId: string, parentHostId: string): string | null; settled(): Promise<void> }

const failure = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 512)

export function createNameSync(input: { hub: NameHub; hosts(): RemoteHost[]; enrolled(): Promise<string[]>; request(hostId: string, payload: JsonObject): Promise<JsonObject>; now?(): number; log?: Log }): NameSync {
  const now = input.now ?? Date.now
  const reading = new Map<string, { again: boolean }>(), flights = new Set<Promise<void>>()
  const online = (hostId: string): boolean => input.hosts().some(host => host.hostId === hostId && host.state === "online")
  const track = (flight: Promise<void>): void => { flights.add(flight); void flight.finally(() => flights.delete(flight)) }
  async function read(hostId: string): Promise<void> {
    const requestedAt = now()
    try {
      let answer: IndexAnswer | "unsupported"
      try { answer = parseIndexAnswer(await input.request(hostId, { op: "index", confirmed: await input.hub.confirmed(hostId) })) }
      catch (error) {
        if (error instanceof RequestError || !(error instanceof Error) || error.message !== "UNSUPPORTED_CAPABILITY") throw error
        answer = "unsupported"
      }
      if (!(await input.enrolled()).includes(hostId)) return
      await input.hub.record(hostId, answer, requestedAt)
    } catch (error) { input.log?.({ type: "names_index_failed", hostId, message: failure(error) }) }
  }
  function changed(hostId: string): void {
    const current = reading.get(hostId)
    if (current) { current.again = true; return }
    if (!online(hostId)) return
    const state = { again: false }
    reading.set(hostId, state)
    track((async () => {
      try {
        do { state.again = false; await read(hostId) } while (state.again && online(hostId))
      } finally { reading.delete(hostId) }
    })())
  }
  return {
    changed,
    tick() {
      track((async () => {
        let enrolled: Set<string>
        try { enrolled = new Set(await input.enrolled()) } catch (error) { input.log?.({ type: "names_retain_failed", message: failure(error) }); return }
        try { await input.hub.retain(enrolled) } catch (error) { input.log?.({ type: "names_retain_failed", message: failure(error) }) }
        for (const host of input.hosts()) if (enrolled.has(host.hostId)) changed(host.hostId)
      })())
    },
    async settled() { while (flights.size) await Promise.all([...flights]) },
  }
}

export function createLaptopNames(input: { hub: NameHub; remotes(): RemoteHost[]; inventory: { list(): Promise<HostEnrollment[]> }; request(hostId: string, payload: JsonObject): Promise<JsonObject>; log?: Log }): LaptopNames {
  const enrolled = async (): Promise<string[]> => (await input.inventory.list()).map(host => host.hostId)
  const sync = createNameSync({ hub: input.hub, hosts: input.remotes, enrolled, request: input.request, ...(input.log ? { log: input.log } : {}) })
  return {
    changed: sync.changed,
    tick: sync.tick,
    async forgotten() { await input.hub.retain(new Set(await enrolled())) },
    remotes: () => input.hub.decorate(input.remotes()),
    childName: (boxId, childId, parentHostId) => input.hub.childName(boxId, childId, parentHostId),
    settled: sync.settled,
  }
}