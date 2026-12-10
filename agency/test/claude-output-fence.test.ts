import assert from "node:assert/strict"
import test from "node:test"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { patchCommandOutputFence, type ToolCallRenderer } from "../src/agent/claude-output-fence.js"

const RENDERER = new URL("../../../node-bin/node_modules/@agentclientprotocol/claude-agent-acp/dist/tool-calls/renderer.js", import.meta.url).href
const PRELOAD = new URL("../src/agent/claude-adapter-preload.js", import.meta.url).href
const TASKS_NOTE = ["```tasks", "not done", "```", "interview", "+ ```tasks", "not done", "```", "- [x] compass project"].join("\n")
const textRenderer = { capabilities: { terminalOutput: false, terminalOutputDelta: false, air: { client: false } } }

type Renderer = { fieldsOfResult(this: unknown, toolUse: unknown, result: unknown, facts: unknown): { content: { content: { text: string } }[] } }
const { AcpToolCallRenderer } = await import(RENDERER) as { AcpToolCallRenderer: ToolCallRenderer }
patchCommandOutputFence(AcpToolCallRenderer)
const renderer = AcpToolCallRenderer.prototype as unknown as Renderer

test("command output that contains fences gets a longer fence from the installed adapter's renderer", () => {
  const fields = renderer.fieldsOfResult.call(textRenderer, { id: "tool-1" }, { tool_use_id: "tool-1" }, { command: { output: TASKS_NOTE + "\n" } })
  assert.equal(fields.content[0]!.content.text, "````console\n" + TASKS_NOTE + "\n````")
})

test("command output without fences keeps the adapter's three-backtick fence", () => {
  const fields = renderer.fieldsOfResult.call(textRenderer, { id: "tool-1" }, { tool_use_id: "tool-1" }, { command: { output: "ok\n" } })
  assert.equal(fields.content[0]!.content.text, "```console\nok\n```")
})

test("the preload patches the renderer beside the adapter entry and refuses a renderer without fieldsOfResult", async t => {
  const root = await mkdtemp(join(tmpdir(), "agency-fence-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const run = async (rendererSource: string) => {
    await mkdir(join(root, "tool-calls"), { recursive: true })
    await writeFile(join(root, "package.json"), JSON.stringify({ type: "module" }))
    await writeFile(join(root, "tool-calls/renderer.js"), rendererSource)
    await writeFile(join(root, "main.js"), `import { AcpToolCallRenderer } from "./tool-calls/renderer.js"\nprocess.stdout.write(new AcpToolCallRenderer().fieldsOfResult({}, {}, { command: { output: ${JSON.stringify(TASKS_NOTE)} } }).content[0].content.text)`)
    const child = spawn(process.execPath, ["--import", PRELOAD, join(root, "main.js")], { stdio: ["ignore", "pipe", "pipe"] })
    let stdout = "", stderr = ""
    child.stdout.on("data", chunk => { stdout += chunk })
    child.stderr.on("data", chunk => { stderr += chunk })
    const [code] = await once(child, "close") as [number]
    return { code, stdout, stderr }
  }
  const patched = await run("export class AcpToolCallRenderer { fieldsOfResult(toolUse, result, facts) { return { content: [{ type: \"content\", content: { type: \"text\", text: \"```console\\n\" + facts.command.output.trimEnd() + \"\\n```\" } }] } } }")
  assert.equal(patched.code, 0, patched.stderr)
  assert.equal(patched.stdout, "````console\n" + TASKS_NOTE + "\n````")
  const refused = await run("export class AcpToolCallRenderer {}")
  assert.notEqual(refused.code, 0)
  assert.match(refused.stderr, /fieldsOfResult is missing/)
})