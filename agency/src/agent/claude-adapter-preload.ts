import { realpathSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { patchCommandOutputFence, type ToolCallRenderer } from "./claude-output-fence.js"

const entry = process.argv[1]
if (!entry) throw new Error("claude-agent-acp: the adapter entry point is unknown, so command output cannot be fenced")
const renderer = await import(new URL("./tool-calls/renderer.js", pathToFileURL(realpathSync(entry))).href) as { AcpToolCallRenderer?: ToolCallRenderer }
if (!renderer.AcpToolCallRenderer) throw new Error("claude-agent-acp: tool-calls/renderer.js no longer exports AcpToolCallRenderer, so command output cannot be fenced")
patchCommandOutputFence(renderer.AcpToolCallRenderer)