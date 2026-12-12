import { randomUUID } from "node:crypto"
import { hostname as systemHostname } from "node:os"
import { createAgentIndex } from "../agent/agent-index.js"
import type { JsonObject } from "../agent/session-config.js"
import { unwrapReply } from "../delegation/reply.js"
import { createHostInventory } from "../hosts/inventory.js"
import { createHostRole, type HostRole } from "../hosts/role.js"
import { REQUEST_CODES, RequestError } from "../live/errors.js"
import { liveErrorReply, REQUEST_PROTOCOL, type LiveReply } from "../live/protocol.js"
import { createNameHub, parseAddress, type AgentAddress, type NameHub } from "./hub.js"
import { BAD_TARGET, createNameStore, isName, parseConfirmedNames, parseName, type ConfirmedNames, type NameStore } from "./store.js"

export type { AgentAddress } from "./hub.js"
export type NameRequest = { target: string; name: string | null; callerAgentId?: string }
export type Naming = {
  resolve(target: string, scope: "local" | "any"): Promise<AgentAddress>
  name(request: NameRequest): Promise<AgentAddress>
  hostLabel(): Promise<string>
  release(agentId: string): Promise<void>
  answerUpward(payload: unknown, sourceHostId: string): Promise<LiveReply>
}

export const NOT_CONNECTED = "this devbox is not connected to the laptop"
export const OLD_LAPTOP = "the laptop runs an older build"
export const ONLY_SELF = "inside an Agency agent, agy name can name only that agent"
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const NOT_LAPTOP = "this Handler is not the laptop"

const invalidReply = (): never => { throw new RequestError("FAILED", "the laptop sent an invalid reply") }

export function createHostLabel(input: { role(): Promise<HostRole>; store: NameStore; hostname?(): string }): () => Promise<string> {
  const hostname = input.hostname ?? systemHostname
  return async () => {
    const role = await input.role()
    if (role === "hub") return "laptop"
    if (role === "devbox") {
      const label = (await input.store.confirmed()).hostLabel
      if (label !== null && label !== "laptop") return label
    }
    return hostname().split(".")[0]!
  }
}

function upwardResult(reply: unknown): Record<string, unknown> {
  let result: JsonObject
  try { result = unwrapReply(reply) } catch (error) {
    if (error instanceof RequestError && (reply as { ok?: unknown } | null)?.ok === false && (REQUEST_CODES as readonly string[]).includes(error.code)) throw error
    return invalidReply()
  }
  if (typeof result !== "object" || result === null || Array.isArray(result)) return invalidReply()
  return result
}

export function createNaming(input: { hostId: string; store: NameStore; hub: NameHub; role(): Promise<HostRole>; hostLabel(): Promise<string>; known(agentId: string): Promise<boolean>; owners(): number; upward(payload: JsonObject): Promise<unknown> }): Naming {
  const here = async (agentId: string, name: string | null): Promise<AgentAddress> => ({ agentId, hostId: input.hostId, host: await input.hostLabel(), name })
  const labelled = (address: AgentAddress): Promise<AgentAddress> => address.hostId === input.hostId ? here(address.agentId, address.name) : Promise.resolve(address)
  let claims: Promise<unknown> = Promise.resolve()
  const connected = (): void => { if (input.owners() === 0) throw new RequestError("UNAVAILABLE", NOT_CONNECTED) }
  const ask = async (payload: JsonObject): Promise<Record<string, unknown>> => {
    connected()
    let reply: unknown
    try { reply = await input.upward(payload) } catch (error) {
      if (error instanceof RequestError) throw error
      if (error instanceof Error && error.message === "UNSUPPORTED_CAPABILITY") throw new RequestError("UNAVAILABLE", OLD_LAPTOP)
      throw new RequestError("UNAVAILABLE", NOT_CONNECTED)
    }
    return upwardResult(reply)
  }
  const askResolve = async (target: string): Promise<AgentAddress> => {
    const result = await ask({ op: "resolve", target })
    if (result.state !== "resolved") return invalidReply()
    return parseAddress(result.agent)
  }
  const find = async (target: string, scope: "local" | "any"): Promise<AgentAddress> => {
    if (UUID.test(target)) {
      if (await input.known(target)) return here(target, (await input.store.list()).get(target) ?? null)
      if (scope === "local") throw new RequestError("NOT_FOUND", "agent " + target + " is not known on this host")
      const role = await input.role()
      if (role === "hub") return input.hub.resolve(target)
      if (role === "devbox") return askResolve(target)
      throw new RequestError("NOT_FOUND", "agent " + target + " is not known on any host")
    }
    if (!isName(target)) throw new RequestError("INVALID", BAD_TARGET)
    if (await input.role() !== "devbox") return input.hub.resolve(target)
    const [confirmed, names] = await Promise.all([input.store.confirmed(), input.store.list()])
    const holders = [...names].filter(([, name]) => name === target)
    if (holders.length === 1 && confirmed.names.some(entry => entry.agentId === holders[0]![0] && entry.name === target)) return here(holders[0]![0], target)
    return askResolve(target)
  }
  const resolve = async (target: string, scope: "local" | "any"): Promise<AgentAddress> => {
    const address = await labelled(await find(target, scope))
    if (scope === "local" && address.hostId !== input.hostId) throw new RequestError("INVALID", "agent " + (address.name ?? address.agentId) + " is on " + address.host + ", not on this host")
    return address
  }
  const claimUpward = async (agentId: string, value: string | null): Promise<ConfirmedNames> => {
    const result = await ask({ op: "claim", agentId, name: value })
    if (result.state !== "claimed") return invalidReply()
    const agent = parseAddress(result.agent)
    if (agent.hostId !== input.hostId || agent.agentId !== agentId || agent.name !== value) return invalidReply()
    let confirmed: ConfirmedNames
    try { confirmed = parseConfirmedNames(result.confirmed) } catch { return invalidReply() }
    if (confirmed.hostLabel !== null && confirmed.hostLabel !== agent.host) return invalidReply()
    return confirmed
  }
  const name = async (request: NameRequest): Promise<AgentAddress> => {
    const value = request.name === null ? null : parseName(request.name)
    const { agentId } = await resolve(request.target, "local")
    if (request.callerAgentId !== undefined && request.callerAgentId !== agentId) throw new RequestError("INVALID", ONLY_SELF)
    if (await input.role() !== "devbox") return labelled(await input.hub.claim(input.hostId, agentId, value))
    const confirmed = await claimUpward(agentId, value)
    await input.store.set(agentId, value)
    await input.store.confirm(confirmed)
    return here(agentId, value)
  }
  const release = async (agentId: string): Promise<void> => {
    if (await input.role() !== "devbox" || input.owners() === 0) return
    await input.store.confirm(await claimUpward(agentId, null))
  }
  const serially = <T>(action: () => Promise<T>): Promise<T> => {
    const claim = claims.then(action)
    claims = claim.catch(() => undefined)
    return claim
  }
  return {
    resolve,
    hostLabel: () => input.hostLabel(),
    name: request => serially(() => name(request)),
    release: agentId => serially(() => release(agentId)),
    async answerUpward(payload, sourceHostId) {
      const requestId = randomUUID()
      try {
        if (await input.role() !== "hub") throw new RequestError("UNAVAILABLE", NOT_LAPTOP)
        const request = typeof payload === "object" && payload !== null && !Array.isArray(payload) ? payload as Record<string, unknown> : {}
        const keys = Object.keys(request).sort().join(",")
        if (request.op === "claim" && keys === "agentId,name,op" && typeof request.agentId === "string" && (request.name === null || typeof request.name === "string")) {
          const agent = await input.hub.claim(sourceHostId, request.agentId, request.name)
          return { protocol: REQUEST_PROTOCOL, requestId, ok: true, result: { state: "claimed", agent, confirmed: await input.hub.confirmed(sourceHostId) } as never }
        }
        if (request.op === "resolve" && keys === "op,target" && typeof request.target === "string")
          return { protocol: REQUEST_PROTOCOL, requestId, ok: true, result: { state: "resolved", agent: await resolve(request.target, "any") } as never }
        throw new RequestError("INVALID", "invalid names request")
      } catch (error) { return liveErrorReply({ requestId }, error) }
    },
  }
}

export async function resolveStored(root: string, hostId: string, target: string): Promise<AgentAddress> {
  const store = createNameStore(root), index = createAgentIndex(root), inventory = createHostInventory(root)
  const hostRole = createHostRole({ root, enrolled: async () => (await inventory.list()).length })
  const role = () => hostRole.role(), hostLabel = createHostLabel({ role, store })
  const hub = createNameHub({ root, hostId, local: store, hosts: () => [], ownLabel: hostLabel })
  await hub.load()
  const known = async (agentId: string): Promise<boolean> => await index.has(agentId) || (await store.list()).has(agentId)
  return createNaming({ hostId, store, hub, role, hostLabel, known, owners: () => 0, upward: () => Promise.reject(new Error("HOST_UNAVAILABLE")) }).resolve(target, "local")
}