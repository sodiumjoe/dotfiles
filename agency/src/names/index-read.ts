import { randomUUID } from "node:crypto"
import type { AgentIndex } from "../agent/agent-index.js"
import { RequestError } from "../live/errors.js"
import { liveErrorReply, REQUEST_PROTOCOL, type LiveReply } from "../live/protocol.js"
import type { JsonObject } from "../agent/session-config.js"
import { isName, parseConfirmedNames, type NameStore } from "./store.js"
import type { IndexAgent, IndexAnswer } from "./hub.js"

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