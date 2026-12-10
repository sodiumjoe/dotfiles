import type { AcpStartupDiagnostic } from "./failure-diagnostics.js"
import type { Readable, Writable } from "node:stream"
import { createAcpDecoder } from "../acp/protocol.js"
import { cloneWireJson, encodeWireJson, wireJsonBytes } from "../acp/wire-json.js"
import { object } from "../config/validate.js"
import type { ConfiguredLaunchContract } from "./contracts.js"
import { configurationSnapshot, projectRestorableSettings, validateConfiguration, validateMetadata, type JsonObject, type SessionConfiguration } from "./session-config.js"
import { AgentError, ProviderRequestError, agentFailure, agentText, parseAgentRecordV3, type AgentRecordV3, type SessionStart, type AgentFailure, type AgentLimits } from "./types.js"
import { validateStructuredContent, validateNativeUpdate, validateNativePromptResponse, type AcpObservation } from "./session-events.js"

export type ProviderSession = { sessionId: string; protocolVersion: 1; result: JsonObject; capabilities: JsonObject; configuration: SessionConfiguration }
export type AcpConnection = {
  initialize(record: AgentRecordV3, contract: ConfiguredLaunchContract, session: SessionStart, signal: AbortSignal): Promise<ProviderSession>
  request(method: string, params: JsonObject, signal?: AbortSignal): Promise<JsonObject>
  notify(method: string, params: JsonObject): void
  respond(id: string | number, result: JsonObject): Promise<void>
  snapshot(): SessionConfiguration
  cancelPrompt(): Promise<void>
  close(): void
  fault: Promise<AgentFailure>
}
type Pending = { method: string; params: JsonObject; resolve(value: JsonObject): void; reject(error: Error): void; timer?: NodeJS.Timeout; dispose(): void }
export function withoutAgencyMetadata(params: JsonObject): JsonObject {
  const routed = { ...cloneWireJson(params) }
  if (Object.hasOwn(routed, "_meta")) { const meta = { ...object(routed._meta) } as JsonObject; delete meta.agency; routed._meta = meta }
  return routed
}
export function withNativeSession(params: JsonObject, nativeSessionId: string): JsonObject { return { ...withoutAgencyMetadata(params), sessionId: nativeSessionId } }

export type DroppedUpdate = { method: string; sessionUpdate: string | null; reason: "unexpected notification" | "update for another session" | "invalid update"; excerpt: string }
const EXCERPT_CHARACTERS = 512

export function createAcpConnection(input: { readable: Readable; writable: Writable; limits: AgentLimits; now?: () => number; deadline?: number; overallDeadline?: number; onUpdate?(event: AcpObservation): void; onRequest?(message: JsonObject): void; onDropped?(value: DroppedUpdate): void }): AcpConnection {
  const { readable, writable, limits } = input, now = input.now ?? (() => performance.now())
  const pending = new Map<number, Pending>(), providerRequests = new Set<string | number>(), writes = new Set<(error?: Error | null) => void>()
  let nextId = 0, closed = false, failure: AgentError | null = null
  let sessionId: string | null = null, loading = false, ready = false, cancellation: Promise<void> | undefined
  let configuration = configurationSnapshot({}), capabilities: JsonObject = {}, initialization: Promise<ProviderSession> | undefined
  let startupDeadline = Math.min(input.deadline ?? Infinity, input.overallDeadline ?? Infinity), initializationTimer: NodeJS.Timeout | undefined
  let startupPhase: AcpStartupDiagnostic["phase"] = "initialize", startupStartedAt: number | undefined, replayUpdates = 0
  const earlyUpdates: JsonObject[] = []
  let earlyUpdateBytes = 0
  const prompts = new Set<number>(), cancelledPrompts = new Map<number, NodeJS.Timeout>()
  const finishPrompt = (id: number): void => {
    prompts.delete(id); clearTimeout(cancelledPrompts.get(id)); cancelledPrompts.delete(id)
    if (!cancelledPrompts.size) cancellation = undefined
    if (!prompts.size) providerRequests.clear()
  }
  const faultDeferred = Promise.withResolvers<AgentFailure>()
  const fail = (error: unknown): void => {
    if (failure) return
    failure = error instanceof AgentError ? error : new AgentError("INVALID_PROTOCOL")
    if (failure.code === "STARTUP_TIMEOUT" && !failure.diagnostic && !ready && startupStartedAt !== undefined) failure = new AgentError(failure.code, { boundary: "acp_transport", causeCode: failure.code, startup: { phase: startupPhase, elapsedMs: Math.max(0, Math.floor(now() - startupStartedAt)), replayUpdates } })
    clearTimeout(initializationTimer)
    earlyUpdates.length = 0; earlyUpdateBytes = 0
    for (const timer of cancelledPrompts.values()) clearTimeout(timer)
    cancelledPrompts.clear()
    for (const waiter of pending.values()) { clearTimeout(waiter.timer); waiter.dispose(); waiter.reject(failure) }
    pending.clear(); providerRequests.clear()
    for (const finish of [...writes]) finish(failure)
    faultDeferred.resolve(agentFailure(failure))
  }
  const check = () => {
    if (failure) throw failure
    if (closed) throw new AgentError("STARTUP_FAILED")
    if (!ready && now() >= startupDeadline) throw new AgentError("STARTUP_TIMEOUT")
  }
  const write = (frame: JsonObject): Promise<void> => new Promise((resolve, reject) => {
    let bytes: Buffer
    try {
      check(); bytes = Buffer.from(encodeWireJson({ jsonrpc: "2.0", ...frame }) + "\n")
      if (!writable.writable || writable.destroyed) throw new AgentError("STARTUP_FAILED")
    } catch (error) { reject(error); return }
    let settled = false
    const finish = (error?: Error | null) => {
      if (settled) return
      settled = true; clearTimeout(timer); writes.delete(finish)
      if (error) reject(error); else resolve()
    }
    const timer = setTimeout(() => finish(new AgentError("STARTUP_TIMEOUT")), limits.rpcMs)
    writes.add(finish)
    try { writable.write(bytes, finish) } catch (error) { finish(error as Error) }
  })
  const request = (method: string, raw: JsonObject, signal?: AbortSignal): Promise<JsonObject> => {
    let params: JsonObject
    try {
      check()
      if (pending.size >= 128) throw method === "session/prompt" ? new ProviderRequestError({ code: -32000, message: "Too many pending requests" }) : new AgentError("INVALID_PROTOCOL")
      params = withoutAgencyMetadata(raw)
    } catch (error) { return Promise.reject(error) }
    const id = ++nextId
    if (method === "session/prompt") {
      if (!ready || params.sessionId !== sessionId || !Array.isArray(params.prompt)) return Promise.reject(new AgentError("NOT_READY"))
      try { params.prompt.forEach(validateStructuredContent) } catch { return Promise.reject(new AgentError("INVALID_PROTOCOL")) }
      prompts.add(id)
    }
    const result = new Promise<JsonObject>((resolve, reject) => {
      const abort = () => fail(new AgentError("STARTUP_FAILED"))
      const waiter: Pending = { method, params, resolve, reject, dispose: () => signal?.removeEventListener("abort", abort) }
      if (method !== "session/prompt") waiter.timer = setTimeout(() => fail(new AgentError("STARTUP_TIMEOUT")), Math.max(1, Math.min(["initialize", "session/new", "session/load"].includes(method) ? 30000 : limits.rpcMs, startupDeadline - now())))
      pending.set(id, waiter)
      signal?.addEventListener("abort", abort, { once: true })
      if (signal?.aborted) abort()
      if (!failure) void write({ id, method, params }).catch(fail)
    })
    return method === "session/prompt" ? result.finally(() => finishPrompt(id)) : result
  }
  const synchronizeMode = (canonical: boolean): void => {
    const modes = configuration.modes, options = configuration.configOptions.filter(option => option.category === "mode")
    if (!modes || options.length !== 1) return
    const option = options[0]!, values = projectRestorableSettings({ configOptions: options }).configValues
    const value = canonical ? values?.[String(option.id)] : modes.currentModeId
    if (typeof value !== "string" || !Array.isArray(modes.availableModes) || !modes.availableModes.some(mode => object(mode).id === value) || projectRestorableSettings({ configOptions: [{ ...option, currentValue: value }] }).configValues?.[String(option.id)] !== value) return
    modes.currentModeId = value; option.currentValue = value
  }
  const applyResult = (result: JsonObject, method: string) => {
    validateConfiguration(result)
    if (Object.hasOwn(result, "availableCommands")) validateNativeUpdate({ sessionUpdate: "available_commands_update", availableCommands: result.availableCommands })
    if (method === "session/new" || method === "session/load") configuration = configurationSnapshot(result, configuration.revision + 1)
    else if (Array.isArray(result.configOptions) || result.models || result.modes) configuration = configurationSnapshot({ ...configuration, ...result }, configuration.revision + 1)
    if (Array.isArray(result.configOptions) || result.modes) synchronizeMode(Array.isArray(result.configOptions))
  }
  function receive(raw: unknown): void {
    const frame = object(raw) as JsonObject
    if (frame.jsonrpc !== "2.0") throw new AgentError("INVALID_PROTOCOL")
    if (Object.hasOwn(frame, "_meta")) object(frame._meta)
    if (typeof frame.method === "string") {
      if (frame.result !== undefined || frame.error !== undefined) throw new AgentError("INVALID_PROTOCOL")
      const params = object(frame.params) as JsonObject
      if (Object.hasOwn(params, "_meta")) object(params._meta)
      if (Object.hasOwn(frame, "id")) {
        if (typeof frame.id !== "string" && (typeof frame.id !== "number" || !Number.isSafeInteger(frame.id))) throw new AgentError("INVALID_PROTOCOL")
        const id = frame.id as string | number
        if (providerRequests.has(id)) throw new AgentError("INVALID_PROTOCOL")
        if (frame.method !== "session/request_permission") { void write({ id, error: { code: -32601, message: "Client RPC is not supported" } }).catch(fail); return }
        if (params.sessionId !== sessionId || !sessionId || !Array.isArray(params.options) || !params.options.length || params.options.length > 32) throw new AgentError("INVALID_PROTOCOL")
        const toolCall = object(params.toolCall)
        validateNativeUpdate({ ...toolCall, sessionUpdate: "tool_call_update" })
        const optionIds = params.options.map(raw => {
          const option = object(raw)
          validateMetadata(option)
          if (typeof option.kind !== "string" || !["allow_once", "allow_always", "reject_once", "reject_always"].includes(option.kind) || typeof option.name !== "string") throw new AgentError("INVALID_PROTOCOL")
          return agentText(option.optionId, 1024)
        })
        if (new Set(optionIds).size !== optionIds.length) throw new AgentError("INVALID_PROTOCOL")
        providerRequests.add(id); input.onRequest?.(structuredClone(frame)); return
      }
      if (frame.method.startsWith("_") || frame.method === "auth/status_update") return
      if (frame.method === "session/update" && !sessionId && startupStartedAt !== undefined && startupPhase === "session/new" && [...pending.values()].some(waiter => waiter.method === "session/new")) {
        const bytes = wireJsonBytes(frame) + 1
        if (earlyUpdates.length >= 128 || bytes > 1048576 || earlyUpdateBytes + bytes > 8388608) throw new AgentError("INVALID_PROTOCOL")
        validateMetadata(params); validateNativeUpdate(params.update, false)
        const nativeSessionId = agentText(params.sessionId, 1024)
        if (earlyUpdates.length && object(earlyUpdates[0]!.params).sessionId !== nativeSessionId) throw new AgentError("INVALID_PROTOCOL")
        earlyUpdates.push(frame); earlyUpdateBytes += bytes
        return
      }
      const drop = (reason: DroppedUpdate["reason"]): void => {
        const kind = params.update && typeof params.update === "object" ? (params.update as JsonObject).sessionUpdate : undefined
        try { input.onDropped?.({ method: frame.method as string, sessionUpdate: typeof kind === "string" ? kind.slice(0, 64) : null, reason, excerpt: JSON.stringify(params.update ?? params).slice(0, EXCERPT_CHARACTERS) }) } catch {}
      }
      if (!sessionId) throw new AgentError("INVALID_PROTOCOL")
      if (frame.method !== "session/update") { drop("unexpected notification"); return }
      if (params.sessionId !== sessionId) { drop("update for another session"); return }
      let update: JsonObject
      try { validateMetadata(params); update = validateNativeUpdate(params.update, false) as JsonObject }
      catch { drop("invalid update"); return }
      if (loading) replayUpdates++
      if (update.sessionUpdate === "config_option_update") applyResult({ configOptions: update.configOptions! }, "update")
      if (update.sessionUpdate === "available_commands_update") configuration.availableCommands = (update.availableCommands ?? []) as JsonObject[]
      if (update.sessionUpdate === "current_mode_update" && configuration.modes) { configuration.modes.currentModeId = update.currentModeId!; synchronizeMode(false) }
      const extra = Object.fromEntries(Object.keys(params).filter(key => key !== "sessionId" && key !== "update").map(key => [key, params[key]])) as JsonObject
      try { input.onUpdate?.({ update: update as AcpObservation["update"], replay: loading, ...(Object.keys(extra).length ? { params: cloneWireJson(extra) } : {}), ...(frame._meta ? { meta: cloneWireJson(frame._meta) as JsonObject } : {}) }) } catch {}
      return
    }
    if (typeof frame.id !== "number" || !pending.has(frame.id) || Object.hasOwn(frame, "result") === Object.hasOwn(frame, "error")) throw new AgentError("INVALID_PROTOCOL")
    const waiter = pending.get(frame.id)!
    if (Object.hasOwn(frame, "error")) {
      const error = object(frame.error)
      if (!Number.isSafeInteger(error.code) || typeof error.message !== "string" || !error.message.length) throw new AgentError("INVALID_PROTOCOL")
      pending.delete(frame.id); clearTimeout(waiter.timer); waiter.dispose()
      const code = ["session/new", "session/load"].includes(waiter.method) && error.code === -32000 && error.message === "Authentication required" ? "AUTH_REQUIRED" : waiter.method === "session/load" && error.code === -32602 && error.message === "Session not found" ? "SESSION_UNAVAILABLE" : "STARTUP_FAILED"
      waiter.reject(Object.assign(waiter.method === "session/prompt" ? new ProviderRequestError(structuredClone(error) as JsonObject) : new AgentError(code), { providerCode: error.code, noMutation: error.code === -32602 || error.code === -32601 })); return
    }
    const result = object(frame.result) as JsonObject
    if (waiter.method === "initialize") {
      if (result.protocolVersion !== 1) throw new AgentError("INVALID_PROTOCOL")
      capabilities = structuredClone(object(result.agentCapabilities)) as JsonObject
      if (capabilities.loadSession !== undefined && typeof capabilities.loadSession !== "boolean") throw new AgentError("INVALID_PROTOCOL")
    }
    if (waiter.method === "session/new") {
      const nativeSessionId = agentText(result.sessionId, 1024)
      if (earlyUpdates.some(frame => object(frame.params).sessionId !== nativeSessionId)) throw new AgentError("INVALID_PROTOCOL")
      sessionId = nativeSessionId
    }
    if (waiter.method === "session/load" && result.sessionId !== undefined && result.sessionId !== sessionId) throw new AgentError("INVALID_PROTOCOL")
    if (waiter.method === "session/prompt") validateNativePromptResponse(result)
    if (waiter.method === "session/prompt") finishPrompt(frame.id)
    applyResult(result, waiter.method)
    if (waiter.method === "session/new") {
      const queued = earlyUpdates.splice(0); earlyUpdateBytes = 0
      for (const frame of queued) { check(); receive(frame) }
      check()
    }
    if (waiter.method === "session/set_model" && configuration.models && !result.models) { configuration.models.currentModelId = waiter.params.modelId!; configuration.revision++ }
    if (waiter.method === "session/set_mode" && configuration.modes && !result.modes && !Array.isArray(result.configOptions)) { configuration.modes.currentModeId = waiter.params.modeId!; synchronizeMode(false); configuration.revision++ }
    pending.delete(frame.id); clearTimeout(waiter.timer); waiter.dispose(); waiter.resolve(structuredClone(result))
  }
  let eof = false
  const transport = createAcpDecoder(frame => {
    if (!closed && !failure) receive(frame.method === "session/update" ? frame : JSON.parse(encodeWireJson(frame)))
  }, error => fail(eof ? new AgentError("STARTUP_FAILED") : error instanceof AgentError && error.code === "INVALID_AGENT_STATE" ? new AgentError("INVALID_PROTOCOL") : error))
  const data = (chunk: Buffer) => {
    if (closed || failure) return
    try { check(); transport.feed(chunk) }
    catch (error) { fail(error instanceof AgentError && error.code === "INVALID_AGENT_STATE" ? new AgentError("INVALID_PROTOCOL") : error) }
  }
  const ended = () => { eof = true; transport.end(); fail(new AgentError("STARTUP_FAILED")) }
  readable.on("data", data); readable.on("end", ended); readable.on("close", ended); readable.on("error", fail); writable.on("error", fail); writable.on("close", ended)
  return {
    fault: faultDeferred.promise, request,
    notify(method, params) { void write({ method, params: withoutAgencyMetadata(params) }).catch(fail) },
    respond(id, result) { if (!providerRequests.delete(id)) throw new AgentError("INVALID_PROTOCOL"); return write({ id, result }).catch(error => { fail(error); throw error }) },
    snapshot: () => structuredClone(configuration),
    initialize(raw, contract, session, signal) {
      return initialization ??= (async () => {
        const record = parseAgentRecordV3(raw)
        startupStartedAt = now()
        startupDeadline = Math.min(startupDeadline, now() + limits.startupMs)
        initializationTimer = setTimeout(() => fail(new AgentError("STARTUP_TIMEOUT")), Math.max(1, startupDeadline - now()))
        try {
          await request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, signal)
          const params = withoutAgencyMetadata({ cwd: record.definition.cwd, mcpServers: [], ...session.params })
          if (params.cwd !== record.definition.cwd || !Array.isArray(params.mcpServers)) throw new AgentError("INVALID_AGENT_STATE")
          let result: JsonObject
          if (session.kind === "load") {
            if (capabilities.loadSession !== true) throw new AgentError("RESTORE_UNSUPPORTED")
            sessionId = agentText(session.sessionId, 1024); loading = true; startupPhase = "session/load"
            result = await request("session/load", { ...params, sessionId }, signal); loading = false
          } else {
            startupPhase = "session/new"
            result = await request("session/new", params, signal)
          }
          startupPhase = "configuration"
          const selected = { ...(!configuration.models && record.settings.modelId ? { [contract.modelOption]: record.settings.modelId } : {}), ...(!configuration.modes && record.settings.modeId && contract.modeOption ? { [contract.modeOption]: record.settings.modeId } : {}), ...record.settings.configValues }
          const legacySelections: { method: string; field: string; value: string }[] = []
          for (const [field, method, choices, key] of [["modelId", "session/set_model", "availableModels", "modelId"], ["modeId", "session/set_mode", "availableModes", "id"]] as const) {
            const value = record.settings[field], state = field === "modelId" ? configuration.models : configuration.modes
            const optionId = field === "modelId" ? contract.modelOption : contract.modeOption
            if (optionId && record.settings.configValues?.[optionId] !== undefined) continue
            if (!value) continue
            if (state) {
              if (!Array.isArray(state[choices]) || !(state[choices] as JsonObject[]).some(choice => choice[key] === value)) throw new AgentError("SELECTION_UNSUPPORTED")
              legacySelections.push({ method, field, value })
            } else {
              if (!optionId) throw new AgentError("SELECTION_UNSUPPORTED")
              selected[optionId] = value
            }
          }
          for (const { method, field, value } of legacySelections) await request(method, { sessionId, [field]: value }, signal)
          const acknowledged: Record<string, string | boolean> = {}
          const choices = Object.entries(selected).sort(([a], [b]) => a === contract.modelOption ? -1 : b === contract.modelOption ? 1 : 0)
          for (const [configId, value] of choices) {
            const option = configuration.configOptions.find(option => option.id === configId)
            if (!option) { if (session.kind === "load") continue; throw new AgentError("SELECTION_UNSUPPORTED") }
            if (projectRestorableSettings({ configOptions: [{ ...option, currentValue: value }] }).configValues?.[configId] !== value) throw new AgentError("SELECTION_UNSUPPORTED")
            if (option.currentValue !== value) {
              const response = await request("session/set_config_option", { sessionId, configId, value }, signal)
              const values = projectRestorableSettings(response).configValues ?? {}
              if (Object.entries({ ...acknowledged, [configId]: value }).some(([id, requested]) => values[id] !== requested)) throw new AgentError("SELECTION_UNSUPPORTED")
            }
            if (configuration.configOptions.find(option => option.id === configId)?.currentValue !== value) throw new AgentError("SELECTION_UNSUPPORTED")
            acknowledged[configId] = value
          }
          if (Object.entries(acknowledged).some(([id, value]) => configuration.configOptions.find(option => option.id === id)?.currentValue !== value) || legacySelections.some(({ field, value }) => field === "modelId" ? configuration.models?.currentModelId !== value : configuration.modes?.currentModeId !== value)) throw new AgentError("SELECTION_UNSUPPORTED")
          check(); ready = true; startupDeadline = Infinity
          return { sessionId: sessionId!, protocolVersion: 1, result: structuredClone(result), capabilities: structuredClone(capabilities), configuration: structuredClone(configuration) }
        } catch (error) { fail(error); throw failure! }
        finally { clearTimeout(initializationTimer) }
      })()
    },
    cancelPrompt() {
      if (!prompts.size) return Promise.resolve()
      if ([...prompts].every(id => cancelledPrompts.has(id))) return cancellation ?? Promise.resolve()
      for (const id of prompts) if (!cancelledPrompts.has(id)) cancelledPrompts.set(id, setTimeout(() => fail(new AgentError("STARTUP_TIMEOUT")), 5000))
      return cancellation = write({ method: "session/cancel", params: { sessionId } })
    },
    close() {
      if (closed) return
      closed = true; fail(new AgentError("STARTUP_FAILED"))
      readable.off("data", data); readable.off("end", ended); readable.off("close", ended); readable.off("error", fail); writable.off("error", fail); writable.off("close", ended)
    },
  }
}