import type { AgentView } from "../acp/permissions.js"
import type { RemoteHost } from "../hosts/remote-rosters.js"
import type { RosterRow } from "../live/roster.js"

export type SwitchTarget = { agentId: string; hostname: string | null; label: string; view: AgentView }

export const MARK = "󰌗 "
export const LIST = "#{pane_id}\t#{@remote_host}\t#{@remote_control_path}\t#{window_activity}\t#{pane_title}"
export const CLIENTS = "#{client_name}\t#{client_session}\t#{client_activity}"
const SHOW = 'require("sodium.agency").show_agent(_A)'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const PANE = /^%[0-9]+$/
const CONTROL = /[\x00-\x1f\x7f]/

function label(host: RemoteHost): string {
  if (host.name) return host.name
  return /^[^.]+/.exec(host.hostname)?.[0] ?? host.hostname
}

function pick(views: AgentView[]): AgentView | undefined {
  return views.find(view => view.jumpable && view.focused) ?? views.find(view => view.jumpable)
}

export function findTarget(result: { agents: RosterRow[]; hosts: RemoteHost[] }, agentId: string): SwitchTarget | "not-found" | "not-open" {
  const candidates: Array<{ row: RosterRow; host: RemoteHost | null }> = [...result.agents.map(row => ({ row, host: null })), ...result.hosts.filter(host => host.state === "online").flatMap(host => host.agents.map(row => ({ row, host })))]
  const found = candidates.find(({ row }) => row.agentId === agentId && row.live !== null)
  if (!found) return "not-found"
  const view = pick(found.row.live!.views)
  if (!view) return "not-open"
  return { agentId, hostname: found.host?.hostname ?? null, label: found.host ? label(found.host) : "laptop", view }
}

const path = (value: unknown): boolean => typeof value === "string" && Buffer.byteLength(value) <= 1024 && value.startsWith("/") && !CONTROL.test(value)
const host = (value: unknown): boolean => typeof value === "string" && Buffer.byteLength(value) <= 253 && /^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(value)

export function valid(target: SwitchTarget): boolean {
  const tmux = target.view.tmux
  if (!tmux || typeof target.agentId !== "string" || !UUID.test(target.agentId) || typeof tmux.pane !== "string" || !PANE.test(tmux.pane) || !path(target.view.nvim)) return false
  return target.hostname === null || host(target.hostname) && path(tmux.socket)
}

export function quote(value: string): string { return "'" + value.replaceAll("'", "'\\''") + "'" }

export function expression(agentId: string): string { return "luaeval('" + SHOW + "', '" + agentId + "')" }

export function sshArgv(control: string, hostname: string, remote: string): string[] {
  return ["ssh", "-n", "-S", control, "-o", "ControlMaster=no", "-o", "ProxyCommand=false", "-o", "BatchMode=yes", hostname, remote]
}

export function remoteTmux(socket: string, pane: string): string {
  return '"$HOME"/bin/tmux -S ' + quote(socket) + " select-window -t " + quote(pane) + " \\; select-pane -t " + quote(pane)
}

export function remoteNvim(server: string, agentId: string): string {
  return '"$HOME"/bin/nvim --server ' + quote(server) + " --remote-expr " + quote(expression(agentId))
}

const activity = (value: string): number | null => /^[0-9]+$/.test(value) ? Number(value) : null

export function laptopPane(stdout: string, hostname: string): { pane: string; control: string } | null {
  let best: { pane: string; control: string } | null = null, latest = -Infinity
  for (const line of stdout.split("\n")) {
    const match = /^([^\t]*)\t([^\t]*)\t([^\t]*)\t([^\t]*)\t(.*)$/.exec(line)
    if (!match) continue
    const [, pane, remote, control, raw, title] = match as unknown as [string, string, string, string, string, string]
    const value = activity(raw)
    if (PANE.test(pane) && remote === hostname && control !== "" && !control.includes("%") && !CONTROL.test(control) && title.includes(MARK) && value !== null && value > latest) {
      best = { pane, control }
      latest = value
    }
  }
  return best
}

export function chooseClient(stdout: string, session: string): string | null {
  let any: string | null = null, anyAt = -Infinity, attached: string | null = null, attachedAt = -Infinity
  for (const line of stdout.split("\n")) {
    const [name, owner, raw] = line.split("\t")
    const value = activity(raw ?? "")
    if (!name || owner === undefined || value === null) continue
    if (value > anyAt) { any = name; anyAt = value }
    if (owner === session && value > attachedAt) { attached = name; attachedAt = value }
  }
  return attached ?? any
}