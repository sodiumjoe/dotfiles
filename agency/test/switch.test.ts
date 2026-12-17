import assert from "node:assert/strict"
import test from "node:test"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { liveHandlerFixture } from "./live-support.js"
import { runControl, productionControlDependencies } from "../src/cli/control.js"
import { RequestError } from "../src/live/errors.js"
import type { AgentView } from "../src/acp/permissions.js"
import type { RemoteHost } from "../src/hosts/remote-rosters.js"
import type { RosterRow } from "../src/live/roster.js"
import { findTarget, type SwitchTarget } from "../src/switch/plan.js"
import { switchTo, type Run } from "../src/switch/run.js"

const laptopId = "11111111-1111-4111-8111-111111111111", devboxId = "22222222-2222-4222-8222-222222222222"
const hostname = "qa-mydev--obs.northwest.stripe.io"
const listFormat = "#{pane_id}\t#{@remote_host}\t#{@remote_control_path}\t#{window_activity}\t#{pane_title}"
const forbidden = ["prefix", "key-table", "nest", "unnest", "send-keys"]
const expression = (agentId: string): string => "luaeval('require(\"sodium.agency\").show_agent(_A)', '" + agentId + "')"
const ssh = (remote: string): string[] => ["ssh", "-n", "-S", "/Users/me/.ssh/cm-obs", "-o", "ControlMaster=no", "-o", "ProxyCommand=false", "-o", "BatchMode=yes", hostname, remote]
const tmux = (pane: string): string[][] => [["tmux", "-u", "switch-client", "-t", pane], ["tmux", "-u", "select-window", "-t", pane], ["tmux", "-u", "select-pane", "-t", pane]]

function laptopTarget(): SwitchTarget {
  return { agentId: laptopId, hostname: null, label: "laptop", view: { tmux: { socket: "/private/tmp/tmux-501/default", pane: "%12", session: "main", window: 4 }, nvim: "/tmp/nvim.12.sock", focused: true, jumpable: true } }
}
function devboxTarget(nvim = "/tmp/nvim.3.sock"): SwitchTarget {
  return { agentId: devboxId, hostname, label: "obs", view: { tmux: { socket: "/tmp/tmux-1000/default", pane: "%3", session: "󰌗 ", window: 2 }, nvim, focused: false, jumpable: true } }
}

const lines = (values: string[]): string => values.join("\n") + "\n"
const defaultPanes = lines([
  "%20\t" + hostname + "\t/Users/me/.ssh/cm-obs\t100\t󰌗 work",
  "%21\t" + hostname + "\t/Users/me/.ssh/cm-obs\t200\t󰌗 work",
  "%22\t" + hostname + "\t/Users/me/.ssh/cm-obs\t300\tzsh",
  "%23\tother.example\t/Users/me/.ssh/cm-other\t400\t󰌗 work",
  "%24\t" + hostname + "\t/Users/me/.ssh/cm-%r@%h\t500\t󰌗 work",
  "%25\t\t\t600\t󰌗 work",
  "%1\t\t\t700\tnvim",
])

type Answer = { code: number; stdout: string } | undefined
function harness(respond?: (argv: string[]) => Answer) {
  const argvs: string[][] = []
  const run: Run = async argv => {
    argvs.push([...argv])
    const answer = respond?.(argv)
    if (answer) return answer
    if (argv[0] === "tmux" && argv[2] === "list-panes") return { code: 0, stdout: defaultPanes }
    if (argv[0] === "nvim" || argv[0] === "ssh" && argv.at(-1)!.includes("bin/nvim")) return { code: 0, stdout: "true\n" }
    return { code: 0, stdout: "" }
  }
  return { argvs, run }
}
async function attempt(target: SwitchTarget, respond?: (argv: string[]) => Answer, inTmux = true) {
  const h = harness(respond)
  try { return { argvs: h.argvs, outcome: await switchTo(target, { run: h.run, inTmux }), error: null } } catch (error) {
    assert.ok(error instanceof RequestError)
    return { argvs: h.argvs, outcome: null, error: { code: error.code, message: error.message } }
  }
}
const clients = (session: string, list: string[]) => (argv: string[]): Answer => argv[2] === "display" ? { code: 0, stdout: session + "\n" } : argv[2] === "list-clients" ? { code: 0, stdout: lines(list) } : undefined

const scenarios = {
  laptop: () => attempt(laptopTarget()),
  devbox: () => attempt(devboxTarget()),
  noWindow: () => attempt(devboxTarget(), argv => argv[2] === "list-panes" ? { code: 0, stdout: lines(["%22\t" + hostname + "\t/Users/me/.ssh/cm-obs\t300\tzsh"]) } : undefined),
  failedTmux: () => attempt(laptopTarget(), argv => argv[2] === "select-window" ? { code: 1, stdout: "" } : undefined),
  falseShow: () => attempt(laptopTarget(), argv => argv[0] === "nvim" ? { code: 0, stdout: "false\n" } : undefined),
  falseDevboxShow: () => attempt(devboxTarget(), argv => argv[0] === "ssh" && argv.at(-1)!.includes("bin/nvim") ? { code: 0, stdout: "v:null\n" } : undefined),
  outside: () => attempt(laptopTarget(), clients("main", ["/dev/ttys001\tother\t900", "/dev/ttys002\tmain\t100", "/dev/ttys003\tmain\t50"]), false),
  outsideDevbox: () => attempt(devboxTarget(), clients("work", ["/dev/ttys001\twork\t900"]), false),
}

test("a laptop row selects its pane and shows the session", async () => {
  const result = await scenarios.laptop()
  assert.deepEqual(result.argvs, [...tmux("%12"), ["nvim", "--server", "/tmp/nvim.12.sock", "--remote-expr", expression(laptopId)]])
  assert.equal(result.outcome, "switched")
})

test("a devbox row goes through the laptop pane and the control connection", async () => {
  const result = await scenarios.devbox()
  assert.deepEqual(result.argvs, [["tmux", "-u", "list-panes", "-a", "-F", listFormat], ...tmux("%21"),
    ssh(`"$HOME"/bin/tmux -S '/tmp/tmux-1000/default' select-window -t '%3' \\; select-pane -t '%3'`),
    ssh(`"$HOME"/bin/nvim --server '/tmp/nvim.3.sock' --remote-expr '` + expression(devboxId).replaceAll("'", "'\\''") + "'")])
  assert.equal(result.outcome, "switched")
})

test("panes not showing the devbox are skipped", async () => {
  const values = (await scenarios.devbox()).argvs.flat()
  for (const skipped of ["%20", "%22", "%23", "%24", "%25", "%1"]) assert.ok(!values.includes(skipped), skipped)
})

test("the ssh command can't open a new connection", async () => {
  let count = 0
  for (const scenario of [scenarios.devbox, scenarios.falseDevboxShow]) {
    for (const argv of (await scenario()).argvs.filter(argv => argv[0] === "ssh")) {
      count++
      assert.deepEqual(argv.slice(0, 10), ["ssh", "-n", "-S", "/Users/me/.ssh/cm-obs", "-o", "ControlMaster=no", "-o", "ProxyCommand=false", "-o", "BatchMode=yes"])
      assert.equal(argv.length, 12)
    }
  }
  assert.equal(count, 4)
})

test("the remote command string is quoted for the remote shell", async t => {
  const plain = (await scenarios.devbox()).argvs, odd = (await attempt(devboxTarget("/tmp/it's here/nvim.sock"))).argvs
  const dir = await mkdtemp(join(tmpdir(), "agy-switch-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, "bin"))
  for (const name of ["nvim", "tmux"]) {
    await writeFile(join(dir, "bin", name), "#!/bin/sh\nprintf '%s\\n' \"$(basename \"$0\")\"\nfor arg in \"$@\"; do printf '%s\\n' \"$arg\"; done\n")
    await chmod(join(dir, "bin", name), 0o700)
  }
  const shell = (remote: string): Promise<string[]> => new Promise((resolve, reject) => {
    execFile("sh", ["-c", remote], { env: { HOME: dir, PATH: process.env.PATH ?? "/usr/bin:/bin" } }, (error, stdout) => error ? reject(error) : resolve(stdout.trim().split("\n")))
  })
  assert.deepEqual(await shell(plain[4]![11]!), ["tmux", "-S", "/tmp/tmux-1000/default", "select-window", "-t", "%3", ";", "select-pane", "-t", "%3"])
  assert.deepEqual(await shell(plain[5]![11]!), ["nvim", "--server", "/tmp/nvim.3.sock", "--remote-expr", expression(devboxId)])
  assert.deepEqual(await shell(odd[5]![11]!), ["nvim", "--server", "/tmp/it's here/nvim.sock", "--remote-expr", expression(devboxId)])
})

test("no laptop window for the box fails with No open window for obs", async () => {
  const result = await scenarios.noWindow()
  assert.deepEqual(result.argvs, [["tmux", "-u", "list-panes", "-a", "-F", listFormat]])
  assert.deepEqual(result.error, { code: "UNAVAILABLE", message: "No open window for obs" })
  assert.deepEqual((await attempt(devboxTarget(), argv => argv[2] === "list-panes" ? { code: 1, stdout: "" } : undefined)).error, { code: "FAILED", message: "Could not switch: tmux list-panes" })
})

test("a failed tmux command fails with Could not switch: tmux select-window", async () => {
  const result = await scenarios.failedTmux()
  assert.deepEqual(result.argvs, tmux("%12").slice(0, 2))
  assert.deepEqual(result.error, { code: "FAILED", message: "Could not switch: tmux select-window" })
  assert.deepEqual((await attempt(devboxTarget(), argv => argv[0] === "ssh" && argv.at(-1)!.includes("bin/tmux") ? { code: 255, stdout: "" } : undefined)).error, { code: "FAILED", message: "Could not switch: devbox tmux" })
})

test("a false show result gives switched_not_shown", async () => {
  const laptop = await scenarios.falseShow(), devbox = await scenarios.falseDevboxShow()
  assert.deepEqual([laptop.argvs.length, laptop.outcome], [4, "switched_not_shown"])
  assert.deepEqual([devbox.argvs.length, devbox.outcome], [6, "switched_not_shown"])
  assert.equal((await attempt(laptopTarget(), argv => argv[0] === "nvim" ? { code: 1, stdout: "true\n" } : undefined)).outcome, "switched_not_shown")
})

test("an invalid location runs nothing", async () => {
  const bad: Array<(target: SwitchTarget) => void> = [
    target => { target.view.tmux!.pane = "%3; rm" },
    target => { target.agentId = "not-a-uuid" },
    target => { target.view.nvim = "relative.sock" },
    target => { target.view.tmux!.socket = "/tmp/a\nb" },
    target => { target.hostname = "-oProxyCommand=x" },
    target => { target.view.tmux = null },
  ]
  for (const mutate of bad) {
    const target = devboxTarget()
    mutate(target)
    const result = await attempt(target)
    assert.deepEqual(result.argvs, [])
    assert.deepEqual(result.error, { code: "INVALID", message: "Could not switch: invalid session location" })
  }
  const laptop = laptopTarget()
  laptop.view.nvim = "relative.sock"
  assert.deepEqual((await attempt(laptop)).argvs, [])
})

test("no command changes nesting", async () => {
  let total = 0
  for (const scenario of Object.values(scenarios)) {
    for (const argv of (await scenario()).argvs) {
      total++
      for (const value of argv) for (const word of forbidden) assert.ok(!new RegExp("(?<![A-Za-z0-9-])" + word + "(?![A-Za-z0-9-])").test(value), word + " in " + JSON.stringify(argv))
    }
  }
  assert.ok(total > 0)
})

test("outside tmux the client attached to the pane's session is targeted", async () => {
  const result = await scenarios.outside()
  assert.deepEqual(result.argvs, [["tmux", "-u", "display", "-p", "-t", "%12", "#{session_name}"], ["tmux", "-u", "list-clients", "-F", "#{client_name}\t#{client_session}\t#{client_activity}"],
    ["tmux", "-u", "switch-client", "-c", "/dev/ttys002", "-t", "%12"], ...tmux("%12").slice(1), ["nvim", "--server", "/tmp/nvim.12.sock", "--remote-expr", expression(laptopId)]])
  assert.equal(result.outcome, "switched")
  const elsewhere = await attempt(laptopTarget(), clients("main", ["/dev/ttys001\tother\t900", "/dev/ttys004\tthird\t950"]), false)
  assert.deepEqual(elsewhere.argvs[2], ["tmux", "-u", "switch-client", "-c", "/dev/ttys004", "-t", "%12"])
  assert.deepEqual((await scenarios.outsideDevbox()).argvs.slice(1, 4), [["tmux", "-u", "display", "-p", "-t", "%21", "#{session_name}"], ["tmux", "-u", "list-clients", "-F", "#{client_name}\t#{client_session}\t#{client_activity}"], ["tmux", "-u", "switch-client", "-c", "/dev/ttys001", "-t", "%21"]])
})

test("outside tmux with no client fails with No tmux client attached", async () => {
  const result = await attempt(laptopTarget(), argv => argv[2] === "display" ? { code: 0, stdout: "main\n" } : undefined, false)
  assert.equal(result.argvs.length, 2)
  assert.deepEqual(result.error, { code: "UNAVAILABLE", message: "No tmux client attached" })
  assert.deepEqual((await attempt(laptopTarget(), argv => argv[2] === "display" ? { code: 1, stdout: "" } : undefined, false)).error, { code: "FAILED", message: "Could not switch: tmux display" })
  assert.deepEqual((await attempt(laptopTarget(), argv => argv[2] === "list-clients" ? { code: 1, stdout: "" } : undefined, false)).error, { code: "FAILED", message: "Could not switch: tmux list-clients" })
})

test("findTarget reports not-found and not-open", () => {
  const view = (pane: string, focused: boolean, jumpable = true): AgentView => ({ tmux: { socket: "/tmp/tmux-1000/default", pane, session: null, window: null }, nvim: "/tmp/nvim.sock", focused, jumpable })
  const row = (agentId: string, views: AgentView[] | null): RosterRow => ({ agentId, live: views && { views } }) as unknown as RosterRow
  const host = (state: RemoteHost["state"], name: string | null, agents: RosterRow[]): RemoteHost => ({ hostId: "h", hostname, name, state, since: null, handlerGeneration: null, agents, error: null })
  const unseen = randomUUID(), closed = randomUUID(), stopped = randomUUID(), offline = randomUUID(), named = randomUUID()
  const result = {
    agents: [row(laptopId, [view("%1", false), view("%2", true, false), view("%3", true)]), row(closed, [view("%4", true, false)]), row(stopped, null)],
    hosts: [host("offline", null, [row(offline, [view("%5", true)])]), host("online", null, [row(devboxId, [view("%6", false), view("%7", false)])]), host("online", "box", [row(named, [view("%8", false)])])],
  }
  assert.deepEqual(findTarget(result, laptopId), { agentId: laptopId, hostname: null, label: "laptop", view: view("%3", true) })
  assert.deepEqual(findTarget(result, devboxId), { agentId: devboxId, hostname, label: "qa-mydev--obs", view: view("%6", false) })
  assert.equal((findTarget(result, named) as SwitchTarget).label, "box")
  assert.equal(findTarget(result, closed), "not-open")
  for (const agentId of [unseen, stopped, offline]) assert.equal(findTarget(result, agentId), "not-found")
})

test("agy switch with an unknown session exits 66 with Session not found", async t => {
  const f = await liveHandlerFixture(t)
  await f.start()
  let output = "", errors = ""
  const code = await runControl(["switch", randomUUID(), "--json"], { ...productionControlDependencies(), environment: async () => ({ paths: f.paths, adapter: f.adapter }), cwd: () => f.workspace,
    start: async () => { throw new Error("automatic startup forbidden") }, stdout: value => { output += value }, stderr: value => { errors += value } })
  assert.equal(code, 66)
  assert.deepEqual(JSON.parse(output), { protocol: "agency-request/1", ok: false, error: { code: "NOT_FOUND", message: "Session not found" } })
  assert.equal(errors, "Session not found\n")
  await f.verifyZeroSurvivors()
})

test("an older Handler's unknown operation maps to Update Agency (agy switch failed)", async t => {
  const f = await liveHandlerFixture(t)
  let output = ""
  const code = await runControl(["switch", randomUUID(), "--json"], { ...productionControlDependencies(), environment: async () => ({ paths: f.paths, adapter: f.adapter }), cwd: () => f.workspace,
    inspect: async () => ({ disposition: "live", record: { phase: "ready", generation: "g" } }) as never,
    callLive: async () => ({ ok: false, error: { code: "INVALID", message: "unknown operation sessions" } }) as never, stdout: value => { output += value }, stderr: () => {} })
  assert.equal(code, 69)
  assert.deepEqual(JSON.parse(output).error, { code: "UNAVAILABLE", message: "Update Agency (agy switch failed)" })
})