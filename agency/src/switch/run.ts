import { execFile } from "node:child_process"
import { RequestError } from "../live/errors.js"
import { CLIENTS, LIST, chooseClient, expression, laptopPane, remoteNvim, remoteTmux, sshArgv, valid, type SwitchTarget } from "./plan.js"

export type Run = (argv: string[]) => Promise<{ code: number; stdout: string }>

export const productionRun: Run = argv => new Promise(resolve => {
  const child = execFile(argv[0]!, argv.slice(1), { timeout: 5000, env: process.env, encoding: "utf8" }, (error, stdout) => {
    resolve({ code: error ? typeof error.code === "number" ? error.code : -1 : 0, stdout })
  })
  child.stdin?.end()
})

export async function switchTo(target: SwitchTarget, deps: { run: Run; inTmux: boolean }): Promise<"switched" | "switched_not_shown"> {
  if (!valid(target)) throw new RequestError("INVALID", "Could not switch: invalid session location")
  const tmux = target.view.tmux!
  const step = async (name: string, argv: string[]): Promise<string> => {
    const result = await deps.run(argv)
    if (result.code !== 0) throw new RequestError("FAILED", "Could not switch: " + name)
    return result.stdout
  }
  const show = async (argv: string[]): Promise<"switched" | "switched_not_shown"> => {
    const result = await deps.run(argv)
    return result.code === 0 && result.stdout.trim() === "true" ? "switched" : "switched_not_shown"
  }
  const laptop = async (pane: string): Promise<void> => {
    let client: string | null = null
    if (!deps.inTmux) {
      const session = (await step("tmux display", ["tmux", "-u", "display", "-p", "-t", pane, "#{session_name}"])).replace(/\n$/, "")
      client = chooseClient(await step("tmux list-clients", ["tmux", "-u", "list-clients", "-F", CLIENTS]), session)
      if (client === null) throw new RequestError("UNAVAILABLE", "No tmux client attached")
    }
    await step("tmux switch-client", ["tmux", "-u", "switch-client", ...(client === null ? [] : ["-c", client]), "-t", pane])
    await step("tmux select-window", ["tmux", "-u", "select-window", "-t", pane])
    await step("tmux select-pane", ["tmux", "-u", "select-pane", "-t", pane])
  }
  if (target.hostname === null) {
    await laptop(tmux.pane)
    return show(["nvim", "--server", target.view.nvim, "--remote-expr", expression(target.agentId)])
  }
  const found = laptopPane(await step("tmux list-panes", ["tmux", "-u", "list-panes", "-a", "-F", LIST]), target.hostname)
  if (!found) throw new RequestError("UNAVAILABLE", "No open window for " + target.label)
  await laptop(found.pane)
  await step("devbox tmux", sshArgv(found.control, target.hostname, remoteTmux(tmux.socket, tmux.pane)))
  return show(sshArgv(found.control, target.hostname, remoteNvim(target.view.nvim, target.agentId)))
}