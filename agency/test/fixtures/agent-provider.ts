import { access, appendFile, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

const root = process.env.FIXTURE_ROOT
if (!root || !root.startsWith("/")) throw new Error("fixture root required")
const scenario = process.env.FIXTURE_SCENARIO ?? "normal"
const options = [
  { id: "model", name: "Model", type: "select", currentValue: "model-a", options: [{ value: "model-a", name: "Model A" }] },
  { id: "reasoning", name: "Reasoning", type: "select", currentValue: "low", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
  { id: "mode", name: "Mode", type: "select", currentValue: "plan", options: [{ value: "plan", name: "Plan" }, { value: "review", name: "Review" }] },
]
const exists = async (path: string): Promise<boolean> => { try { await access(path); return true } catch { return false } }
const barrier = async (name: string): Promise<void> => {
  if (!await exists(join(root, `pause-${name}`))) return
  await writeFile(join(root, `at-${name}`), "ready", { mode: 0o600 })
  while (!await exists(join(root, `release-${name}`))) await new Promise(resolve => setTimeout(resolve, 20))
}
const send = (value: unknown): void => { process.stdout.write(JSON.stringify(value) + "\n") }
const emit = async (value: unknown): Promise<void> => {
  const bytes = Buffer.from(JSON.stringify(value) + "\n")
  if (scenario === "utf8") {
    const start = bytes.indexOf(Buffer.from("🙂"))
    if (start >= 0) {
      process.stdout.write(bytes.subarray(0, start + 1))
      await new Promise(resolve => setTimeout(resolve, 15))
      process.stdout.write(bytes.subarray(start + 1, start + 3))
      await new Promise(resolve => setTimeout(resolve, 15))
      process.stdout.write(bytes.subarray(start + 3))
      return
    }
  }
  await new Promise<void>((resolve, reject) => process.stdout.write(bytes, error => error ? reject(error) : resolve()))
}
const update = (value: unknown) => emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "fixture-session", update: value } })
if (scenario === "ignore-term") process.on("SIGTERM", () => undefined)
let buffer = "", serial = Promise.resolve(), cancelledOnce = false, activePrompt: number | null = null, loaded = false, fastValue: string | boolean | undefined
process.stdin.on("data", (chunk: Buffer) => {
  buffer += chunk.toString("utf8")
  if (Buffer.byteLength(buffer) > 1048576) process.exit(2)
  let index: number
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index); buffer = buffer.slice(index + 1)
    serial = serial.then(async () => {
      const request = JSON.parse(line)
      if (request.method === undefined) return
      await appendFile(join(root, "requests.jsonl"), JSON.stringify(request) + "\n", { mode: 0o600 })
      if (request.method === "session/cancel") {
        if (Object.hasOwn(request, "id") || request.params.sessionId !== "fixture-session") throw new Error("wrong cancellation")
        if (activePrompt !== null) { send({ jsonrpc: "2.0", id: activePrompt, result: { stopReason: "cancelled" } }); activePrompt = null; cancelledOnce = true }
        return
      }
      let result: unknown
      if (request.method === "initialize") result = { protocolVersion: 1, agentCapabilities: { loadSession: true } }
      else if (request.method === "session/new" || request.method === "session/load") {
        loaded = request.method === "session/load"
        await barrier("session")
        if (request.method === "session/load" && scenario === "large-replay") {
          const limit = await exists(join(root, "replay-limit")) ? await readFile(join(root, "replay-limit"), "utf8") : ""
          if (limit === "frame") await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x".repeat(1048576) } })
          else if (limit === "history") {
            for (let i = 0; i < 12; i++) await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x".repeat(786432) } })
          } else if (await exists(join(root, "replay-turn.json"))) {
            const prior = JSON.parse(await readFile(join(root, "replay-turn.json"), "utf8"))
            await update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: prior.prompt } })
            await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: prior.answer } })
            await update({ sessionUpdate: "session_info_update", title: prior.prompt })
          }
        }
        result = { sessionId: "fixture-session", configOptions: options }
      } else if (request.method === "session/set_config_option") {
        if (request.params.sessionId !== "fixture-session") throw new Error("wrong session")
        if (scenario === "restore-fast-mode" && request.params.configId === "fast-mode") {
          if (fastValue === undefined) throw new Error("missing fast-mode option")
          fastValue = request.params.value
        } else {
          const option = options.find(option => option.id === request.params.configId)
          if (!option || !option.options.some(value => value.value === request.params.value)) throw new Error("unsupported selection")
          option.currentValue = request.params.value
          if (scenario === "alias" && option.id === "model") option.currentValue = "model-b"
          if (scenario === "permission") {
            send({ jsonrpc: "2.0", id: "permission", method: "session/request_permission", params: { sessionId: "fixture-session", toolCall: { toolCallId: "fixture-tool" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] } })
            return
          }
          if (option.id === "mode") await barrier("configured")
        }
        result = { configOptions: options }
      } else if (request.method === "session/prompt") {
        if (request.params.sessionId !== "fixture-session" || request.params.prompt?.length !== 1 || request.params.prompt[0]?.type !== "text") throw new Error("wrong prompt")
        if (scenario === "cancel" && !cancelledOnce) { activePrompt = request.id; return }
        await barrier("prompt")
        const prompt = request.params.prompt[0].text as string
        let answer = `answer:${prompt}`
        if (scenario === "large-replay") {
          answer = "a".repeat(786432)
          await writeFile(join(root, "replay-turn.json"), JSON.stringify({ prompt, answer }), { mode: 0o600 })
        }
        if (prompt.startsWith("AGENCY_ACCEPTANCE_READ ")) {
          if (!prompt.includes("read package.json in the current working directory")) throw new Error("wrong acceptance path")
          const challenge = prompt.slice("AGENCY_ACCEPTANCE_READ ".length).split(":", 1)[0]!
          const metadata = JSON.parse(await readFile(join(process.cwd(), "package.json"), "utf8"))
          if (metadata.name !== "@moon/agency" || metadata.engines?.node !== process.versions.node) throw new Error("wrong acceptance package")
          await writeFile(join(root, "acceptance-session"), challenge, { mode: 0o600 })
          answer = `${challenge} @moon/agency ${process.versions.node}`
        } else if (prompt.startsWith("AGENCY_ACCEPTANCE_RECALL:")) answer = await readFile(join(root, "acceptance-session"), "utf8")
        if (scenario === "tools") {
          for (let i = 0; i < 48; i++) {
            await update({ sessionUpdate: "tool_call", toolCallId: `${prompt}-${i}`, kind: "execute", title: "fixture tool", status: "in_progress", content: [{ type: "content", content: { type: "text", text: "tool output\n".repeat(32) } }] })
            await new Promise(resolve => setTimeout(resolve, 20))
          }
          await update({ sessionUpdate: "tool_call_update", toolCallId: `${prompt}-0`, status: "completed", content: [{ type: "content", content: { type: "text", text: "late partial update" } }] })
        }
        await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } })
        if (scenario === "large-replay") await update({ sessionUpdate: "session_info_update", title: prompt })
        result = { stopReason: "end_turn" }
      } else throw new Error("unexpected fixture request")
      if (scenario === "restore-fast-mode" && ["session/new", "session/load", "session/set_config_option"].includes(request.method)) {
        let configOptions: unknown[] = options
        if (scenario === "restore-fast-mode") {
          const fast = JSON.parse(await readFile(join(root, "fast-mode.json"), "utf8"))
          if (request.method === "session/new" || request.method === "session/load") fastValue = loaded ? fast.loadedValue : fast.savedValue
          if (fastValue !== undefined) {
            const value = fastValue
            configOptions = [...options, typeof value === "boolean" ? { id: "fast-mode", name: "Fast mode", type: "boolean", currentValue: value } : { id: "fast-mode", name: "Fast mode", type: "select", currentValue: value, options: [{ value: "off", name: "Off" }, { value: "on", name: "On" }] }]
          }
          if (loaded && fast.drop) configOptions = configOptions.filter(option => !(fast.drop as string[]).includes((option as { id: string }).id))
          result = fast.omitConfiguration && loaded ? { sessionId: "fixture-session" } : { sessionId: "fixture-session", configOptions }
        }
      }
      send({ jsonrpc: "2.0", id: request.id, result })
    }).catch(() => { process.exitCode = 2; process.stdin.destroy(); process.stdout.destroy(); clearInterval(idle) })
  }
})
process.stdin.on("error", () => undefined)
process.stdout.on("error", () => undefined)
const idle = setInterval(() => undefined, 1000)