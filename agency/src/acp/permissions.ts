import { permissionKey, type PermissionRef } from "../agent/permission-types.js"
import type { PermissionArbiter } from "../agent/permission-arbiter.js"
import { randomUUID } from "node:crypto"
import type { JsonObject } from "../agent/session-config.js"
import { AgentError, type AgentTuple } from "../agent/types.js"

export type PermissionClient = { connectionId: string; send(frame: JsonObject): void; prompts?: boolean; messages?: boolean }
export type PermissionBroker = {
  open(target: AgentTuple, providerId: string | number, params: JsonObject): string | Promise<string>
  attach(target: AgentTuple, client: PermissionClient): void
  attached(target: AgentTuple): number
  promptAttached(target: AgentTuple): number
  focus(connectionId: string, agentIds: string[]): void
  focusAttached(target: AgentTuple): number
  messageAttached(target: AgentTuple): number
  decision(connectionId: string, requestId: string | number, result: JsonObject): Promise<boolean>
  detach(connectionId: string, target?: AgentTuple): void
  invalidate(target: AgentTuple): void
}
type Request = { ref: PermissionRef | null; key: string; target: AgentTuple; providerId: string | number; params: JsonObject; options: Set<string>; offers: Map<string, string> }
const tupleKey = (target: AgentTuple): string => JSON.stringify([target.agentId, target.handlerGeneration, target.providerGeneration])
function declined(params: JsonObject): JsonObject {
  const option = Array.isArray(params.options) ? (params.options as JsonObject[]).find(option => option?.kind === "reject_once" && typeof option.optionId === "string") : undefined
  return { outcome: option ? { outcome: "selected", optionId: option.optionId! } : { outcome: "cancelled" } }
}

export function createPermissionBroker(input: { routing?: PermissionArbiter; cwd?(target: AgentTuple): string; respond(target: AgentTuple, id: string | number, result: JsonObject): unknown }): PermissionBroker {
  const requests = new Map<string, Request>(), clients = new Map<string, { client: PermissionClient; targets: Set<string>; offers: Map<string, Request> }>()
  const focused = new Map<string, Set<string>>()
  const send = (client: PermissionClient, frame: JsonObject): void => { try { client.send(frame) } catch { detach(client.connectionId) } }
  const count = (target: AgentTuple, matches: (client: PermissionClient) => boolean): number => { let found = 0; for (const value of clients.values()) if (matches(value.client) && value.targets.has(tupleKey(target))) found++; return found }
  function offer(request: Request, connectionId: string): void {
    const attached = clients.get(connectionId)
    if (!attached?.targets.has(tupleKey(request.target)) || request.offers.has(connectionId)) return
    const id = "agency-permission:" + randomUUID()
    request.offers.set(connectionId, id); attached.offers.set(id, request)
    const meta = request.params._meta as JsonObject | undefined
    send(attached.client, { jsonrpc: "2.0", id, method: "session/request_permission", params: { ...structuredClone(request.params), sessionId: "agency:" + request.target.agentId, _meta: { ...meta, agency: { version: 1, binding: { ...request.target }, requestId: id, ...(request.ref ? { permissionRef: request.ref } : {}) } } } })
  }
  function remove(request: Request, winner?: string): void {
    requests.delete(request.key)
    const offers = [...request.offers]
    request.offers.clear()
    for (const [connectionId, id] of offers) {
      const attached = clients.get(connectionId)
      attached?.offers.delete(id)
      if (attached && connectionId !== winner) send(attached.client, { jsonrpc: "2.0", method: "agency/permission_withdrawn", params: { sessionId: "agency:" + request.target.agentId, binding: { ...request.target }, requestId: id, ...(request.ref ? { permissionRef: request.ref } : {}), toolCallId: (request.params.toolCall as JsonObject).toolCallId! } })
    }
  }
  function detach(connectionId: string, target?: AgentTuple): void {
    const attached = clients.get(connectionId)
    if (!attached) return
    const key = target && tupleKey(target)
    for (const [id, request] of attached.offers) if (!key || tupleKey(request.target) === key) { attached.offers.delete(id); request.offers.delete(connectionId) }
    if (key) attached.targets.delete(key)
    else clients.delete(connectionId)
  }
  const forget = (connectionId: string, target?: AgentTuple): void => { if (!target) focused.delete(connectionId); detach(connectionId, target) }
  input.routing?.subscribe(event => {
    if (event.kind !== "receipt" && event.kind !== "withdraw") return
    const ref = event.kind === "receipt" ? event.receipt.ref : event.ref
    for (const request of [...requests.values()]) if (request.ref && permissionKey(request.ref) === permissionKey(ref)) remove(request)
  })
  return {
    open(target, providerId, params) {
      const key = JSON.stringify([tupleKey(target), providerId])
      if (requests.has(key)) throw new AgentError("INVALID_PROTOCOL")
      const request: Request = { ref: null, key, target: { ...target }, providerId, params: structuredClone(params), options: new Set((params.options as JsonObject[]).map(option => String(option.optionId))), offers: new Map() }
      requests.set(key, request)
      const publish = () => { for (const connectionId of clients.keys()) offer(request, connectionId); return key }
      if (!input.routing) return publish()
      return input.routing.open(target, params, input.cwd!(target), optionId => Promise.resolve(input.respond(target, providerId, { outcome: { outcome: "selected", optionId } })).then(() => undefined)).then(ref => {
        request.ref = ref
        if (requests.get(key) !== request) { void input.routing!.invalidate(target).catch(() => {}); return key }
        return publish()
      }, error => {
        remove(request)
        if (!(error instanceof AgentError) || error.code !== "INVALID_PROTOCOL") throw error
        return Promise.resolve(input.respond(target, providerId, declined(params))).then(() => key)
      })
    },
    attach(target, client) {
      const attached = clients.get(client.connectionId) ?? { client, targets: new Set<string>(), offers: new Map<string, Request>() }
      attached.client = client; attached.targets.add(tupleKey(target)); clients.set(client.connectionId, attached)
      for (const request of requests.values()) if ((!input.routing || request.ref) && tupleKey(request.target) === tupleKey(target)) offer(request, client.connectionId)
    },
    attached(target) { let count = 0; for (const value of clients.values()) if (value.targets.has(tupleKey(target))) count++; return count },
    focus(connectionId, agentIds) { if (agentIds.length) focused.set(connectionId, new Set(agentIds)); else focused.delete(connectionId) },
    focusAttached(target) { return count(target, client => focused.get(client.connectionId)?.has(target.agentId) === true) },
    promptAttached(target) { return count(target, client => client.prompts === true) },
    messageAttached(target) { return count(target, client => client.prompts === true && client.messages === true) },
    async decision(connectionId, requestId, result) {
      const attached = clients.get(connectionId), request = attached?.offers.get(String(requestId))
      if (!attached || !request || requests.get(request.key) !== request) return false
      const outcome = result?.outcome
      if (outcome && !Array.isArray(outcome) && typeof outcome === "object" && outcome.outcome === "selected" && typeof outcome.optionId === "string" && request.options.has(outcome.optionId)) {
        if (input.routing && request.ref) {
          const receipt = await input.routing.decide(String(requestId).slice("agency-permission:".length), request.ref, outcome.optionId)
          return receipt.state === "applied"
        }
        remove(request, connectionId)
        await input.respond(request.target, request.providerId, { outcome: { outcome: "selected", optionId: outcome.optionId } })
        return true
      }
      attached.offers.delete(String(requestId)); request.offers.delete(connectionId)
      if (outcome && !Array.isArray(outcome) && typeof outcome === "object" && outcome.outcome === "selected") offer(request, connectionId)
      return false
    },
    detach: forget,
    invalidate(target) { void input.routing?.invalidate(target).catch(() => {}); for (const request of [...requests.values()]) if (tupleKey(request.target) === tupleKey(target)) remove(request) },
  }
}