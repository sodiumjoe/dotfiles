import { randomUUID } from "node:crypto"
import type { JsonObject } from "../agent/session-config.js"
import type { MessageCommands } from "../messaging/commands.js"
import { UNAVAILABLE_MESSAGING } from "../messaging/model.js"
import type { Naming } from "../names/naming.js"
import type { RemoteHost } from "../hosts/remote-rosters.js"
import type { LiveCore } from "./core.js"
import { RequestError } from "./errors.js"
import { liveErrorReply, parseLiveRequest, REQUEST_PROTOCOL, type LiveReply, type LiveRequest, type LiveResult } from "./protocol.js"

export async function dispatchLive(core: LiveCore, raw: unknown, delegate?: (request: Extract<LiveRequest, { op: "delegate" }>) => Promise<JsonObject>, naming?: Pick<Naming, "resolve" | "name">, messages?: MessageCommands, remotes?: () => RemoteHost[]): Promise<LiveReply> {
  let request: LiveRequest
  try { request = parseLiveRequest(raw) }
  catch (error) {
    const requestId = typeof raw === "object" && raw !== null && typeof (raw as { requestId?: unknown }).requestId === "string" ? (raw as { requestId: string }).requestId : "00000000-0000-4000-8000-000000000000"
    core.failed("parse", undefined, error)
    return liveErrorReply({ requestId }, error)
  }
  const names = (): Pick<Naming, "resolve" | "name"> => { if (!naming) throw new RequestError("UNAVAILABLE", "names are unavailable"); return naming }
  const messaging = (): MessageCommands => { if (!messages) throw new RequestError("UNAVAILABLE", UNAVAILABLE_MESSAGING); return messages }
  try {
    let result: LiveResult
    switch (request.op) {
      case "start": { const { protocol: _protocol, requestId: _requestId, op: _op, ...start } = request; result = { state: "agent", agent: await core.start(start) }; break }
      case "restore": result = { state: "agent", agent: await core.restore(request.agentId, request.environment) }; break
      case "stop": result = { state: "agent", agent: await core.stop(request.agentId) }; break
      case "cancel": result = { state: "agent", agent: await core.cancel(request.agentId) }; break
      case "forget": result = await core.forget(request.agentId); break
      case "transcript": result = await core.transcript(request.agentId); break
      case "prompt": result = await core.prompt(request.agentId, request.text, request.environment, request.submissionId); break
      case "set": result = { state: "agent", agent: await core.set(request.agentId, request.setting, request.value) }; break
      case "excerpt": result = await core.excerpt(request.agentId, request.turns); break
      case "agents": { const handoff = core.handoffStatus(); result = { state: "agents", handlerGeneration: core.handlerGeneration, agents: await core.agents(), ...(handoff ? { handoff } : {}) }; break }
      case "sessions": result = { state: "sessions", agents: (await core.agents()).filter(row => row.live !== null), hosts: remotes?.() ?? [] }; break
      case "models": result = await core.models(); break
      case "permissions": result = { state: "permissions", snapshot: await core.permissions.snapshot() }; break
      case "delegate": { if (!delegate) throw new RequestError("UNAVAILABLE", "delegation is unavailable"); result = { state: "delegate", value: await delegate(request) }; break }
      case "resolve": result = { state: "resolved", agent: await names().resolve(request.target, "local") }; break
      case "name": result = { state: "named", agent: await names().name({ target: request.target, name: request.name, ...(request.callerAgentId !== undefined ? { callerAgentId: request.callerAgentId } : {}) }) }; break
      case "send": result = await messaging().send(request.callerAgentId, request.target, request.text); break
      case "reply": result = await messaging().reply(request.callerAgentId, request.messageId, request.text, request.final); break
      case "messages": result = await messaging().list(request.callerAgentId); break
      case "message-close": result = await messaging().close(request.callerAgentId, request.messageId); break
      case "decide": result = { state: "permission", receipt: await core.permissions.decide(randomUUID(), request.ref, request.optionId) }; break
    }
    return { protocol: REQUEST_PROTOCOL, requestId: request.requestId, ok: true, result }
  } catch (error) {
    core.failed(request.op, "agentId" in request ? request.agentId : undefined, error)
    return liveErrorReply(request, error)
  }
}