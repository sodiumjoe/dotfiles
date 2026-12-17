import { randomUUID } from "node:crypto"
import { id } from "../config/validate.js"
import { RequestError } from "../live/errors.js"
import { REQUEST_PROTOCOL } from "../live/protocol.js"
import { findTarget } from "../switch/plan.js"
import { productionRun, switchTo, type Run } from "../switch/run.js"
import type { ControlDependencies } from "./control.js"
import { respond } from "./requests.js"

const UPDATE = "Update Agency (agy switch failed)"

export async function runSwitch(argv: readonly string[], deps: ControlDependencies, switching: { run: Run; inTmux: boolean } = { run: productionRun, inTmux: Boolean(process.env.TMUX) }): Promise<number> {
  return respond(argv, deps, async () => {
    const args = argv.slice(1).filter(value => value !== "--json")
    if (args.length !== 1 || args[0]!.startsWith("-")) throw new RequestError("INVALID", "use agy switch AGENT_ID")
    let agentId: string
    try { agentId = id(args[0]) } catch { throw new RequestError("INVALID", "agent IDs are canonical UUIDs") }
    const env = await deps.environment(), inspection = await deps.inspect(env)
    if (!inspection || inspection.disposition !== "live" || inspection.record.phase !== "ready") throw new RequestError("UNAVAILABLE", "the Agency Handler is not running")
    if (!deps.callLive) throw new RequestError("UNAVAILABLE", "live requests are unavailable")
    const reply = await deps.callLive(env, { protocol: REQUEST_PROTOCOL, requestId: randomUUID(), op: "sessions" })
    if (!reply.ok) {
      if (reply.error.code === "INVALID" && reply.error.message.startsWith("unknown operation")) throw new RequestError("UNAVAILABLE", UPDATE)
      throw new RequestError(reply.error.code, reply.error.message)
    }
    if (reply.result.state !== "sessions") throw new RequestError("FAILED", "the Handler sent a malformed reply")
    const target = findTarget(reply.result, agentId)
    if (target === "not-found") throw new RequestError("NOT_FOUND", "Session not found")
    if (target === "not-open") throw new RequestError("NOT_FOUND", "Session is not open in a pane")
    return { state: "switch", agentId, outcome: await switchTo(target, switching) }
  })
}