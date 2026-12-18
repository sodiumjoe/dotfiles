import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import { createAgentIndex } from "../agent/agent-index.js"
import { snapshotLaunchEnvironment } from "../agent/environment.js"
import { defaultHomes } from "../agent/excerpt.js"
import { parsePermissionRef } from "../agent/permission-types.js"
import { AgentError } from "../agent/types.js"
import { absolutePath, id, keys, object, providerId } from "../config/validate.js"
import { PROTOCOL } from "../control/protocol.js"
import type { HandlerEnvironment } from "../handler/environment.js"
import { readEventLog } from "../handler/event-log.js"
import { PRE_LIVE_HANDLER, PRE_NAMES_HANDLER, RequestError, requestFailure, type RequestCode } from "../live/errors.js"
import { readDialogSetting, writeDialogSetting } from "../hosts/dialog-setting.js"
import { REQUEST_PROTOCOL, type LiveOperation, type LiveResult } from "../live/protocol.js"
import { BAD_CALLER, BAD_MESSAGE_REF, EMPTY_TEXT, MESSAGE_TEXT_BYTES, OUTSIDE_AGENT, PRE_MESSAGES_HANDLER, TEXT_TOO_LARGE, UNAVAILABLE_MESSAGING } from "../messaging/model.js"
import { markForgotten } from "../messaging/records.js"
import { createRoster, withNames, withProjects } from "../live/roster.js"
import { createSessionProjects } from "../live/session-projects.js"
import { createLiveTable } from "../live/state.js"
import { resolveStored } from "../names/naming.js"
import { BAD_TARGET, createNameStore, isName, parseName } from "../names/store.js"
import type { ControlDependencies } from "./control.js"
import { readInputJson, readStdin } from "./input-json.js"

export const REQUEST_COMMANDS = ["start", "restore", "stop", "set", "prompt", "cancel", "agents", "excerpt", "transcript", "models", "permissions", "forget", "name", "log", "delegate", "send", "reply", "messages"]
export const REQUEST_HELP = [
  "AGENT is an agent ID or a name",
  "start [--backend ID] [--agent UUID] [--cwd PATH] [--model ID] [--mode ID] (start an agent and wait until it is ready)",
  "restore AGENT (make a stopped agent live)", "stop AGENT", "set AGENT SETTING VALUE (model, mode or a provider option)",
  "prompt AGENT [--submission-id UUID] (prompt text on stdin; restores a stopped agent first)", "cancel AGENT",
  "agents (indexed and live agents)", "excerpt AGENT [--turns 1-8]", "transcript AGENT", "models", "permissions", "permissions decide --input-json JSON (ref, optionId)", "permissions dialogs [on|off] (show pending permission requests as macOS dialogs on this laptop; works without a Handler)",
  "forget AGENT (delete a stopped agent from the index)", "name AGENT NAME | name AGENT --clear (give an agent a unique name; inside an Agency agent it may name only itself)",
  "log [--agent AGENT] [--since ISO_TIME] [--limit N]",
  "delegate start --input-json - (task, ref, backendId?, model?, mode?) | ask CHILD_UUID --input-json - (text) | stop CHILD_UUID | list (start and manage child agents; runs inside an Agency agent)",
  "send AGENT < text (send a message to any agent on any host; runs inside an Agency agent)",
  "reply MESSAGE_ID [--final] < text (reply to a message you received; --final closes it)",
  "messages | messages close MESSAGE_ID (list your open messages, or give up on one you sent)",
  "switch AGENT_ID (jump to where a live session is open in tmux and show it there; laptop only)",
]
const MESSAGE_OPS = ["send", "reply", "messages", "message-close"]
const MESSAGES_USAGE = "messages or agy messages close MESSAGE_ID"
const exits: Record<RequestCode, number> = { INVALID: 64, NOT_FOUND: 66, UNAVAILABLE: 69, FAILED: 70, BUSY: 75 }

function parse(argv: readonly string[], allowed: string[], count: number, usage: string): { positional: string[]; flags: Map<string, string> } {
  const positional: string[] = [], flags = new Map<string, string>()
  for (let index = 1; index < argv.length; index++) {
    const value = argv[index]!
    if (value === "--json") continue
    if (!value.startsWith("--")) { positional.push(value); continue }
    const next = argv[index + 1]
    if (!allowed.includes(value) || flags.has(value) || next === undefined || next.startsWith("--")) throw new RequestError("INVALID", "use agy " + usage)
    flags.set(value, next); index++
  }
  if (positional.length !== count) throw new RequestError("INVALID", "use agy " + usage)
  return { positional, flags }
}
const isUuid = (value: string | undefined): boolean => { try { id(value); return true } catch { return false } }
const agent = (value: string | undefined): string => { try { return id(value) } catch { throw new RequestError("INVALID", "agent IDs are canonical UUIDs") } }
function messageRef(value: string | undefined): string {
  if (isUuid(value) || /^[0-9a-f]{8}$/.test(value ?? "")) return value!
  throw new RequestError("INVALID", BAD_MESSAGE_REF)
}
function messageCaller(): string {
  const caller = process.env.AGENCY_AGENT_ID
  if (!caller) throw new RequestError("INVALID", OUTSIDE_AGENT)
  if (!isUuid(caller)) throw new RequestError("INVALID", BAD_CALLER)
  return caller
}

export async function runRequests(argv: readonly string[], deps: ControlDependencies): Promise<number> {
  return respond(argv, deps, () => perform(argv, deps))
}

export async function respond(argv: readonly string[], deps: ControlDependencies, work: () => Promise<unknown>): Promise<number> {
  const json = argv.includes("--json")
  const emit = (value: object): void => deps.stdout(JSON.stringify({ protocol: REQUEST_PROTOCOL, ...value }, null, json ? undefined : 2) + "\n")
  try {
    emit({ ok: true, result: await work() })
    return 0
  } catch (error) {
    const failure = requestFailure(error instanceof AgentError && error.code === "USAGE" ? new RequestError("INVALID", "input must be noninteractive JSON or text on stdin") : error)
    emit({ ok: false, error: failure })
    deps.stderr(failure.message + "\n")
    return exits[failure.code]
  }
}

async function perform(argv: readonly string[], deps: ControlDependencies): Promise<unknown> {
  const env = await deps.environment(), environment = snapshotLaunchEnvironment(process.env)
  const live = async (start: boolean): Promise<boolean> => {
    if (start) { try { await deps.start(env) } catch (error) { throw new RequestError("UNAVAILABLE", "the Agency Handler could not start: " + (error instanceof Error ? error.message : String(error))) } return true }
    const inspection = await deps.inspect(env)
    return !!inspection && inspection.disposition === "live" && inspection.record.phase === "ready"
  }
  const answersControl = async (): Promise<boolean> => {
    try {
      const inspection = await deps.inspect(env)
      if (!inspection) return false
      await deps.call(env, { protocol: PROTOCOL, requestId: randomUUID(), handlerGeneration: inspection.record.generation, op: "status" })
      return true
    } catch { return false }
  }
  const call = async (operation: LiveOperation): Promise<LiveResult> => {
    if (!deps.callLive) throw new RequestError("UNAVAILABLE", "live requests are unavailable")
    let reply
    try { reply = await deps.callLive(env, { protocol: REQUEST_PROTOCOL, requestId: randomUUID(), ...operation }) } catch (error) {
      if (error instanceof RequestError && error.code === "UNAVAILABLE" && error.message.startsWith("the Handler did not answer") && await answersControl()) throw new RequestError("UNAVAILABLE", PRE_LIVE_HANDLER)
      throw error
    }
    if (!reply.ok) {
      if (reply.error.code === "INVALID" && (reply.error.message === "unknown operation resolve" || reply.error.message === "unknown operation name")) throw new RequestError("UNAVAILABLE", PRE_NAMES_HANDLER)
      if (reply.error.code === "INVALID" && MESSAGE_OPS.some(op => reply.error.message === "unknown operation " + op)) throw new RequestError("UNAVAILABLE", PRE_MESSAGES_HANDLER)
      throw new RequestError(reply.error.code, reply.error.message)
    }
    return reply.result
  }
  const target = async (value: string | undefined, running: boolean): Promise<string> => {
    if (isUuid(value)) return value!
    if (!isName(value)) throw new RequestError("INVALID", BAD_TARGET)
    if (running) {
      const result = await call({ op: "resolve", target: value }) as { agent: { agentId: string } }
      return result.agent.agentId
    }
    return (await resolveStored(env.paths.persistentRoot, env.paths.hostKey, value)).agentId
  }
  const local = () => ({ index: createAgentIndex(env.paths.persistentRoot), roster: createRoster({ index: createAgentIndex(env.paths.persistentRoot), homes: deps.homes?.() ?? defaultHomes() }), table: createLiveTable() })
  const stopped = (message: string): never => { throw new RequestError("UNAVAILABLE", message + ": the Agency Handler is not running") }
  const messageText = async (): Promise<string> => {
    let bytes: Buffer
    try { bytes = await readStdin(deps, MESSAGE_TEXT_BYTES) } catch (error) { if (error instanceof AgentError && error.code === "INPUT_TOO_LARGE") throw new RequestError("INVALID", TEXT_TOO_LARGE); throw error }
    let text: string
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes) } catch { throw new RequestError("INVALID", "the message text on stdin must be UTF-8") }
    if (!text.trim()) throw new RequestError("INVALID", EMPTY_TEXT)
    return text
  }
  switch (argv[0]) {
    case "start": {
      const { flags } = parse(argv, ["--backend", "--agent", "--cwd", "--model", "--mode"], 0, "start [--backend ID] [--agent UUID] [--cwd PATH] [--model ID] [--mode ID]")
      let backendId, cwd
      try { backendId = flags.has("--backend") ? providerId(flags.get("--backend")) : undefined; cwd = absolutePath(resolve(deps.cwd(), flags.get("--cwd") ?? ".")) } catch { throw new RequestError("INVALID", "--backend must be codex-acp or claude-agent-acp") }
      await live(true)
      return call({ op: "start", agentId: flags.has("--agent") ? agent(flags.get("--agent")) : randomUUID(), cwd, environment, ...(backendId ? { backendId } : {}), ...(flags.has("--model") ? { model: flags.get("--model")! } : {}), ...(flags.has("--mode") ? { mode: flags.get("--mode")! } : {}) })
    }
    case "restore": { const name = parse(argv, [], 1, "restore AGENT").positional[0]; await live(true); return call({ op: "restore", agentId: await target(name, true), environment }) }
    case "prompt": {
      const { positional, flags } = parse(argv, ["--submission-id"], 1, "prompt AGENT [--submission-id UUID] < text")
      const bytes = await readStdin(deps, 262144)
      let text: string
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes) } catch { throw new RequestError("INVALID", "prompt text must be UTF-8") }
      if (!text.trim()) throw new RequestError("INVALID", "prompt text on stdin is empty")
      await live(true)
      const agentId = await target(positional[0], true)
      return call({ op: "prompt", agentId, text, environment, ...(flags.has("--submission-id") ? { submissionId: agent(flags.get("--submission-id")) } : {}) })
    }
    case "stop": case "cancel": case "forget": case "transcript": {
      const op = argv[0], given = parse(argv, [], 1, op + " AGENT").positional[0], running = await live(false), agentId = await target(given, running)
      if (running) return call({ op, agentId })
      const { index, roster, table } = local(), names = createNameStore(env.paths.persistentRoot)
      if (op === "cancel") return stopped("agent " + agentId + " is not live")
      if (op === "transcript") return await roster.transcript(agentId) ?? Promise.reject(new RequestError("NOT_FOUND", "agent " + agentId + " is not known on this host"))
      const row = await roster.row(table, agentId), stored = await names.list()
      if (!row && !(op === "forget" && stored.has(agentId))) throw new RequestError("NOT_FOUND", "agent " + agentId + " is not known on this host")
      const projects = await createSessionProjects({ root: env.paths.persistentRoot })
      if (op === "stop") return { state: "agent", agent: withNames(withProjects([row!], projects), stored)[0]! }
      await markForgotten(env.paths.persistentRoot, agentId)
      await index.remove(agentId)
      await names.set(agentId, null)
      projects.forget(agentId)
      await projects.close()
      return { state: "forgotten", agentId }
    }
    case "set": {
      const { positional } = parse(argv, [], 3, "set AGENT SETTING VALUE"), value = positional[2] === "true" ? true : positional[2] === "false" ? false : positional[2]!
      const running = await live(false), agentId = await target(positional[0], running)
      if (!running) stopped("agent " + agentId + " is not live")
      return call({ op: "set", agentId, setting: positional[1]!, value })
    }
    case "excerpt": {
      const { positional, flags } = parse(argv, ["--turns"], 1, "excerpt AGENT [--turns 1-8]"), turns = Number(flags.get("--turns") ?? 4)
      if (!Number.isInteger(turns) || turns < 1 || turns > 8) throw new RequestError("INVALID", "--turns must be an integer from 1 to 8")
      const running = await live(false), agentId = await target(positional[0], running)
      if (running) return call({ op: "excerpt", agentId, turns })
      const { roster, table } = local()
      return await roster.excerpt(table, agentId, turns) ?? Promise.reject(new RequestError("NOT_FOUND", "agent " + agentId + " is not known on this host"))
    }
    case "agents": {
      parse(argv, [], 0, "agents")
      if (await live(false)) return call({ op: "agents" })
      const { roster, table } = local()
      return { state: "agents", handlerGeneration: null, agents: withNames(withProjects(await roster.rows(table), await createSessionProjects({ root: env.paths.persistentRoot })), await createNameStore(env.paths.persistentRoot).list()) }
    }
    case "name": {
      const args = argv.slice(1).filter(value => value !== "--json")
      if (args.length !== 2) throw new RequestError("INVALID", "use agy name AGENT NAME or agy name AGENT --clear")
      const value = args[1] === "--clear" ? null : parseName(args[1])
      if (!isUuid(args[0]) && !isName(args[0])) throw new RequestError("INVALID", BAD_TARGET)
      const caller = process.env.AGENCY_AGENT_ID
      if (caller !== undefined && caller !== "" && !isUuid(caller)) throw new RequestError("INVALID", "AGENCY_AGENT_ID is not an agent ID")
      await live(true)
      return call({ op: "name", target: args[0]!, name: value, ...(caller ? { callerAgentId: caller } : {}) })
    }
    case "models": { parse(argv, [], 0, "models"); await live(true); return call({ op: "models" }) }
    case "permissions": {
      if (argv[1] === "dialogs") {
        const args = argv.slice(2).filter(value => value !== "--json"), setting = args[0], supported = process.platform === "darwin"
        if (args.length > 1 || setting !== undefined && setting !== "on" && setting !== "off") throw new RequestError("INVALID", "use agy permissions dialogs [on|off]")
        if (setting !== undefined) {
          if (process.env.AGENCY_AGENT_ID) throw new RequestError("INVALID", "agy permissions dialogs cannot run inside an Agency agent")
          if (setting === "on" && !supported) throw new RequestError("INVALID", "permission dialogs need macOS")
          await writeDialogSetting(env.paths.persistentRoot, setting === "on")
        }
        return { state: "permission-dialogs", enabled: await readDialogSetting(env.paths.persistentRoot), supported }
      }
      if (argv[1] === "decide") {
        if (process.env.AGENCY_AGENT_ID) throw new RequestError("INVALID", "agy permissions decide cannot run inside an Agency agent")
        const { flags } = parse(argv.slice(1), ["--input-json"], 0, "permissions decide --input-json JSON")
        let input: Record<string, unknown>
        try { input = object(await readInputJson(flags.get("--input-json"), deps)) } catch (error) { if (error instanceof AgentError && error.code === "INPUT_TOO_LARGE") throw error; throw new RequestError("INVALID", "--input-json must be an object with ref and optionId") }
        if (!await live(false)) stopped("no permission is pending")
        let ref
        try { ref = parsePermissionRef(input.ref) } catch { throw new RequestError("INVALID", "ref must be a permission reference from agy permissions") }
        return call({ op: "decide", ref, optionId: String(input.optionId) })
      }
      parse(argv, [], 0, "permissions")
      if (!await live(false)) stopped("no permission is pending")
      return call({ op: "permissions" })
    }
    case "delegate": {
      const action = argv[1], callerAgentId = process.env.AGENCY_AGENT_ID
      if (!callerAgentId) throw new RequestError("INVALID", "agy delegate must run inside an Agency agent")
      const cwd = absolutePath(resolve(deps.cwd()))
      const body = async (usage: string, required: string[], optional: string[], positional: number): Promise<{ input: Record<string, unknown>; child?: string }> => {
        const parsed = parse(argv.slice(1), ["--input-json"], positional, usage)
        let input: Record<string, unknown>
        try { input = object(await readInputJson(parsed.flags.get("--input-json"), deps)); keys(input, [...required, ...optional.filter(key => Object.hasOwn(input, key))]) } catch (error) { if (error instanceof AgentError && error.code === "INPUT_TOO_LARGE") throw error; throw new RequestError("INVALID", "--input-json must be an object with " + required.concat(optional.map(key => key + "?")).join(", ")) }
        return { input, ...(positional ? { child: agent(parsed.positional[0]) } : {}) }
      }
      let operation: LiveOperation
      if (action === "start") {
        const { input } = await body("delegate start --input-json -", ["task", "ref"], ["backendId", "model", "mode"], 0)
        operation = { op: "delegate", action, callerAgentId, cwd, task: input.task as string, ref: input.ref as string, ...(Object.hasOwn(input, "backendId") ? { backendId: input.backendId as never } : {}), ...(Object.hasOwn(input, "model") ? { model: input.model as string } : {}), ...(Object.hasOwn(input, "mode") ? { mode: input.mode as string } : {}) }
      } else if (action === "ask") {
        const { input, child } = await body("delegate ask CHILD_UUID --input-json -", ["text"], [], 1)
        operation = { op: "delegate", action, callerAgentId, cwd, childId: child!, text: input.text as string }
      } else if (action === "stop") operation = { op: "delegate", action, callerAgentId, cwd, childId: agent(parse(argv.slice(1), [], 1, "delegate stop CHILD_UUID").positional[0]) }
      else if (action === "list") { parse(argv.slice(1), [], 0, "delegate list"); operation = { op: "delegate", action, callerAgentId, cwd } }
      else throw new RequestError("INVALID", "use agy delegate start|ask|stop|list")
      if (!await live(false)) stopped("delegation is unavailable")
      return call(operation)
    }
    case "send": {
      const callerAgentId = messageCaller(), target = parse(argv, [], 1, "send AGENT < text").positional[0]!
      if (!isUuid(target) && !isName(target)) throw new RequestError("INVALID", BAD_TARGET)
      const text = await messageText()
      if (!await live(false)) stopped(UNAVAILABLE_MESSAGING)
      return call({ op: "send", callerAgentId, target, text })
    }
    case "reply": {
      const callerAgentId = messageCaller(), final = argv.includes("--final")
      const messageId = messageRef(parse(argv.filter(value => value !== "--final"), [], 1, "reply MESSAGE_ID [--final] < text").positional[0])
      const text = await messageText()
      if (!await live(false)) stopped(UNAVAILABLE_MESSAGING)
      return call({ op: "reply", callerAgentId, messageId, text, final })
    }
    case "messages": {
      const callerAgentId = messageCaller(), closing = argv[1] === "close"
      const positional = parse(closing ? argv.slice(1) : argv, [], closing ? 1 : 0, MESSAGES_USAGE).positional
      const operation: LiveOperation = closing ? { op: "message-close", callerAgentId, messageId: messageRef(positional[0]) } : { op: "messages", callerAgentId }
      if (!await live(false)) stopped(UNAVAILABLE_MESSAGING)
      return call(operation)
    }
    case "log": {
      const { flags } = parse(argv, ["--agent", "--since", "--limit"], 0, "log [--agent AGENT] [--since ISO_TIME] [--limit N]"), limit = Number(flags.get("--limit") ?? 200)
      if (!Number.isInteger(limit) || limit < 1 || limit > 10000) throw new RequestError("INVALID", "--limit must be an integer from 1 to 10000")
      if (flags.has("--since") && !Number.isFinite(Date.parse(flags.get("--since")!))) throw new RequestError("INVALID", "--since must be an ISO time")
      return { state: "log", events: await readEventLog(env.paths.persistentRoot, { ...(flags.has("--agent") ? { agentId: await target(flags.get("--agent"), await live(false)) } : {}), ...(flags.has("--since") ? { since: new Date(flags.get("--since")!).toISOString() } : {}), limit }) }
    }
  }
  throw new RequestError("INVALID", "unknown command " + String(argv[0]).slice(0, 64))
}