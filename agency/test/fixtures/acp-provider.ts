import { randomUUID } from "node:crypto"
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"

const root = process.env.FIXTURE_ROOT, backend = process.env.FIXTURE_BACKEND ?? "codex-acp"
if (!root || !root.startsWith("/") || !["codex-acp", "claude-agent-acp"].includes(backend)) throw new Error("isolated fixture configuration required")
const log = join(root, backend + ".jsonl"), statePath = join(root, backend + "-native.json")
const options = [
  { id: "model", name: "Model", type: "select", category: "model", currentValue: "model-a", options: [{ value: "model-a", name: "A" }, { value: "model-b", name: "B" }] },
  { id: "reasoning_effort", name: "Reasoning", type: "select", currentValue: "high", options: [{ value: "high", name: "High" }, { value: "low", name: "Low" }] },
  { id: "mode", name: "Mode", type: "select", category: "mode", currentValue: "agent-full-access", options: [{ value: "agent-full-access", name: "Full access" }, { value: "read-only", name: "Read only" }] },
]
if (process.env.FIXTURE_SELECTION) options[0]!.options.push({ value: "model-c", name: "C" })
let modelId = "legacy-a", modeId = "normal", sessionId = process.env.FIXTURE_HISTORY_ROOT ? "native-" + randomUUID() : "native-session"
const promptIds = new Set<string | number>()
let permission: (() => void) | undefined, release: (() => void) | undefined
const send = (frame: unknown) => { process.stdout.write(JSON.stringify(frame) + "\n") }
const reply = (id: string | number, result: unknown) => send({ jsonrpc: "2.0", id, result })
const update = (value: unknown) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: value } })
const exists = async (name: string) => { try { await readFile(join(root!, name)); return true } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return false } }
async function history(user: string, agent: string) {
  const home = process.env.FIXTURE_HISTORY_ROOT
  if (!home) return
  const path = backend === "codex-acp" ? join(home, "codex/sessions/2026/11/14", "rollout-2026-11-14T10-00-00-" + sessionId + ".jsonl") : join(home, "claude/projects", process.cwd().replace(/[^A-Za-z0-9]/g, "-"), sessionId + ".jsonl")
  const full = options[2]!.currentValue === "agent-full-access"
  const context = { type: "turn_context", payload: { model: options[0]!.currentValue, approval_policy: full ? "never" : "on-request", approvals_reviewer: "user", sandbox_policy: { type: full ? "danger-full-access" : "read-only" } } }
  const lines = backend === "codex-acp" ? [context, { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: user }] } }, { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: agent }] } }]
    : [{ type: "user", permissionMode: modeId, message: { role: "user", content: user } }, { type: "assistant", message: { role: "assistant", model: modelId, content: [{ type: "text", text: agent }] } }]
  await mkdir(dirname(path), { recursive: true })
  await appendFile(path, lines.map(line => JSON.stringify(line)).join("\n") + "\n", { mode: 0o600 })
}
async function barrier(name: string) {
  if (!await exists("pause-" + name)) return
  await writeFile(join(root!, "at-" + name), "ready", { mode: 0o600 })
  while (!await exists("release-" + name)) await new Promise(resolve => setTimeout(resolve, 10))
}
const snapshot = () => backend === "codex-acp" ? { configOptions: options, ...(process.env.FIXTURE_SELECTION ? {
  models: { currentModelId: options[0]!.currentValue + "[" + options[1]!.currentValue + "]", availableModels: options[0]!.options.flatMap(model => (model.value === "model-c" ? ["medium", "minimal"] : ["high", "low"]).map(effort => ({ modelId: model.value + "[" + effort + "]", name: model.name + effort }))) }
} : {}) } : {
  models: { currentModelId: modelId, availableModels: [{ modelId: "legacy-a", name: "A" }, { modelId: "legacy-b", name: "B" }] },
  modes: { currentModeId: modeId, availableModes: [{ id: "normal", name: "Normal" }, { id: "review", name: "Review" }] },
}
await appendFile(log, JSON.stringify({ method: "fixture/environment", params: { AGENCY_AGENT_ID: process.env.AGENCY_AGENT_ID ?? null, AGENCY_TEST_EDITOR_MARKER: process.env.AGENCY_TEST_EDITOR_MARKER ?? null, NVIM: process.env.NVIM ?? null, NVIM_SOCKET_PATH: process.env.NVIM_SOCKET_PATH ?? null, CLAUDE_PROJECT: process.env.CLAUDE_PROJECT ?? null } }) + "\n", { mode: 0o600 })
let configurationEmitted = false
const configurationTimer = setInterval(() => { void exists("emit-configuration").then(ready => {
  if (ready && !configurationEmitted) { configurationEmitted = true; update({ sessionUpdate: "config_option_update", configOptions: options }) }
}) }, 10)
configurationTimer.unref()
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
for await (const line of lines) {
  const request = JSON.parse(line)
  await appendFile(log, JSON.stringify(request) + "\n", { mode: 0o600 })
  void dispatch(request).catch(error => {
    send({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message: String(error) } })
  })
}
async function dispatch(request: { id: string | number; method?: string; params?: Record<string, any>; result?: unknown }) {
  const params = request.params ?? {}
  if (!request.method) { permission?.(); permission = undefined; return }
  if (request.method === "initialize") {
    reply(request.id, { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: backend === "codex-acp", audio: false, embeddedContext: true } }, authMethods: [{ id: "fixture-login", name: "Fixture login" }] })
  } else if (request.method === "session/new" || request.method === "session/load") {
    if (params.cwd !== process.cwd() || !Array.isArray(params.mcpServers)) throw new Error("wrong transient session input")
    if (request.method === "session/load") {
      sessionId = params.sessionId
      if (!process.env.FIXTURE_HISTORY_ROOT) try {
        const state = JSON.parse(await readFile(statePath, "utf8"))
        if (state.configOptions) for (const option of options) option.currentValue = state.configOptions.find((value: { id: string }) => value.id === option.id)?.currentValue ?? option.currentValue
        if (state.models) modelId = state.models.currentModelId
        if (state.modes) modeId = state.modes.currentModeId
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error }
    }
    await barrier("session")
    reply(request.id, { sessionId, ...snapshot(), _meta: { fixture: backend } })
  } else if (request.method === "session/set_config_option") {
    const option = options.find(value => value.id === params.configId)
    if (!option || !option.options.some(value => value.value === params.value)) throw new Error("unoffered selection")
    await barrier("setter-before")
    option.currentValue = params.value
    if (process.env.FIXTURE_SELECTION && option.id === "model") {
      options[1]!.options = (params.value === "model-c" ? ["medium", "minimal"] : ["high", "low"]).map(value => ({ value, name: value }))
      options[1]!.currentValue = options[1]!.options[1]!.value
    }
    await writeFile(statePath, JSON.stringify(snapshot()), { mode: 0o600 })
    await barrier("setter-after")
    reply(request.id, snapshot())
  } else if (request.method === "session/set_model" || request.method === "session/set_mode") {
    if (request.method === "session/set_model") modelId = params.modelId
    else { modeId = params.modeId; await barrier("set-mode") }
    await writeFile(statePath, JSON.stringify(snapshot()), { mode: 0o600 })
    reply(request.id, snapshot())
  } else if (request.method === "session/cancel") {
    const current = [...promptIds]
    promptIds.clear()
    permission?.(); permission = undefined; release?.(); release = undefined
    for (const id of current) reply(id, { stopReason: "cancelled" })
  } else if (request.method === "session/prompt") {
    if (params.sessionId !== sessionId || !Array.isArray(params.prompt)) throw new Error("wrong prompt")
    const prompted = params.prompt.filter((value: { type: string }) => value.type === "text").map((value: { text: string }) => value.text).join("\n")
    const text = /<<<agency-message ([0-9a-f]{8})>>>\n([\s\S]*)\n<<<end agency-message \1>>>/.exec(prompted)?.[2] ?? prompted
    if (text === "auth-required") { send({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message: "AUTH_REQUIRED" } }); return }
    if (text === "fail") { process.exit(2) }
    if (text === "provider-busy") { send({ jsonrpc: "2.0", id: request.id, error: { code: -32042, message: "Provider busy", data: { retry: true } } }); return }
    promptIds.add(request.id)
    if (text === "permission" || text === "permission-multiline" || text === "permission-malformed") {
      const wait = new Promise<void>(resolve => { permission = resolve })
      const failure = setInterval(() => { void exists("fail-permission").then(ready => { if (ready) process.exit(2) }) }, 10)
      failure.unref()
      const toolCall = text === "permission-multiline" ? { toolCallId: "fixture-tool", title: "python3 - <<'EOF'\n\tprint(1)\nEOF", kind: "execute" } : text === "permission-malformed" ? { toolCallId: "t".repeat(300), title: "Fixture write", kind: "edit" } : { toolCallId: "fixture-tool", title: "Fixture write", kind: "edit" }
      send({ jsonrpc: "2.0", id: 1, method: "session/request_permission", params: { sessionId, toolCall, options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }, { optionId: "reject-once", name: "Reject", kind: "reject_once" }] } })
      try { await wait } finally { clearInterval(failure) }
    }
    if (text === "partial-held") update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial:" } })
    if (text === "long-held") update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "L".repeat(70000) } })
    if (text === "held" || text === "partial-held" || text === "long-held") await new Promise<void>(resolve => {
      release = resolve
      const timer = setInterval(() => { void exists("release-prompt").then(ready => { if (ready) { clearInterval(timer); resolve() } }) }, 10)
      timer.unref()
    })
    await barrier("prompt")
    if (!promptIds.has(request.id)) return
    if (text === "echo") {
      update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "ec" } })
      update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "ho" } })
      update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "provider context" } })
    }
    if (text === "echo-mismatch") {
      update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "echo-" } })
      update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "different" } })
    }
    if (text === "large-tool") {
      const output = "fixture-large-tool:" + "λ".repeat(1048577)
      update({ sessionUpdate: "tool_call_update", toolCallId: "large-tool", status: "completed", rawOutput: { stdout: output }, content: [{ type: "content", content: { type: "text", text: output } }] })
    }
    if (text === "malformed-update") update({ sessionUpdate: "tool_call_update", toolCallId: "fixture-tool", status: "stalled" })
    if (text === "history") for (let index = 0; index < 8300; index++) update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: String(index) } })
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `answer:${text}` } })
    await history(prompted, `answer:${text}`)
    promptIds.delete(request.id)
    reply(request.id, { stopReason: text === "max-tokens" ? "max_tokens" : "end_turn" })
    if (text === "permission-after-turn") setTimeout(() => send({ jsonrpc: "2.0", id: "after-turn", method: "session/request_permission", params: { sessionId, toolCall: { toolCallId: "after-turn-tool", title: "Background follow-up", kind: "execute" }, options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }, { optionId: "reject-once", name: "Reject", kind: "reject_once" }] } }), 50)
  } else if (request.method === "authenticate") throw new Error("interactive fixture auth forbidden")
  else send({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Unsupported fixture method" } })
}