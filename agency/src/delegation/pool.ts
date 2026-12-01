import { spawn } from "node:child_process"

export type PoolBox = { hostId: string; hostname: string }
export type Pool = {
  create(name: string): Promise<PoolBox>
  remove(name: string): Promise<void>
  unfinished(enrolled: Set<string>): Promise<Array<{ name: string } & PoolBox>>
}

export class UnreadyBox extends Error {}
export const POOL_NAME = /^(.+)-agency-[0-9a-f]{4}$/
const FAILURE_LIMIT = 2000, CREATE_TIMEOUT_MS = 30 * 60 * 1000, READY_TIMEOUT_MS = 10 * 60 * 1000, POLL_MS = 10000, LISTING_TIMEOUT_MS = 20000, MAP_TIMEOUT_MS = 5 * 60 * 1000, DELETE_TIMEOUT_MS = 5 * 60 * 1000
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g

export const failureText = (value: unknown): string => (value instanceof Error ? value.message : String(value)).replace(ANSI, "").trim().slice(-FAILURE_LIMIT)

export function poolOrigin(name: string | null): string {
  const clean = (name ?? "").replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32).replace(/-+$/, "")
  return clean || "agency"
}

export function poolName(origin: string, random: () => string, taken: Set<string>): string {
  for (;;) {
    const name = `${origin}-agency-${random()}`
    if (!taken.has(name)) return name
  }
}

function readyStatus(stdout: string): string | null {
  let value: any
  try { value = JSON.parse(stdout) } catch { return null }
  const hostId = value?.result?.hostId
  return value?.protocol === "agency-control/2" && value.ok === true && value.result?.phase === "ready" && typeof hostId === "string" && /^[a-f0-9]{64}$/.test(hostId) ? hostId : null
}

function listed(stdout: string): Array<{ name: string; host: string }> {
  let value: unknown
  try { value = JSON.parse(stdout) } catch { throw new Error("INVALID_LISTING") }
  if (!Array.isArray(value)) throw new Error("INVALID_LISTING")
  const found: Array<{ name: string; host: string }> = []
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue
    const { name, host } = entry as Record<string, unknown>
    if (typeof name === "string") found.push({ name, host: typeof host === "string" ? host : "" })
  }
  return found
}

export function createPool(input: {
  run(args: string[], timeoutMs: number): Promise<string>
  ssh(host: string): Promise<string>
  enroll(value: PoolBox): Promise<void>
  refresh(): void
  sleep?(ms: number): Promise<void>
  now?(): number
}): Pool {
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))), now = input.now ?? Date.now
  const run = async (args: string[], timeoutMs: number) => {
    try { return await input.run(args, timeoutMs) } catch (error) { throw new Error(failureText(error)) }
  }
  const listing = async () => listed(await run(["remote", "list", "-a", "--raw"], LISTING_TIMEOUT_MS))
  const ready = async (host: string): Promise<PoolBox> => {
    let stdout: string
    try { stdout = await input.ssh(host) } catch (error) { throw new Error(failureText(error)) }
    const hostId = readyStatus(stdout)
    if (!hostId) throw new Error(`Agency on ${host} is not ready: ${failureText(stdout) || "no status"}`)
    return { hostId, hostname: host }
  }
  return {
    async create(name) {
      if ((await listing()).some(entry => entry.name === name)) throw new Error(`A box named ${name} already exists in the pay account`)
      await run(["remote", "new", name, "--repo", "mint:master", "--workspace", "pay-server", "--skip-confirm", "--no-open-code", "--notify-on-ready"], CREATE_TIMEOUT_MS)
      let last = `${name} was not listed with a host`
      try { await run(["box", "map-ssh"], MAP_TIMEOUT_MS) } catch (error) { last = failureText(error) }
      const started = now()
      for (;;) {
        try {
          const host = (await listing()).find(entry => entry.name === name)?.host
          if (host) {
            const box = await ready(host)
            await input.enroll(box)
            input.refresh()
            return box
          }
          last = `${name} was not listed with a host`
        } catch (error) { last = failureText(error) }
        if (now() - started >= READY_TIMEOUT_MS) throw new UnreadyBox(`${name} was not ready after 10 minutes: ${last}`.slice(-FAILURE_LIMIT))
        await sleep(POLL_MS)
      }
    },
    async remove(name) { await run(["remote", "delete", name, "--skip-confirm"], DELETE_TIMEOUT_MS) },
    async unfinished(enrolled) {
      const recovered: Array<{ name: string } & PoolBox> = []
      for (const entry of await listing()) {
        if (!entry.host || !POOL_NAME.test(entry.name) || enrolled.has(entry.host)) continue
        try {
          const box = await ready(entry.host)
          await input.enroll(box)
          recovered.push({ name: entry.name, ...box })
        } catch {}
      }
      if (recovered.length) input.refresh()
      return recovered
    },
  }
}

function spawnText(file: string, args: string[], timeoutMs: number, label: string, maxBytes = 8 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { detached: true, stdio: ["ignore", "pipe", "pipe"] })
    const chunks: Buffer[] = []
    let size = 0, tail = "", settled = false
    const finish = (error: Error | null, stdout = "") => {
      if (settled) return
      settled = true; clearTimeout(timer)
      if (!error) { resolve(stdout); return }
      try { if (child.pid) process.kill(-child.pid, "SIGKILL") } catch {}
      child.stdout.destroy(); child.stderr.destroy()
      reject(error)
    }
    const timer = setTimeout(() => finish(new Error(failureText(`${label} timed out after ${Math.round(timeoutMs / 1000)}s: ${tail}`))), timeoutMs)
    timer.unref()
    child.stdout.on("data", (chunk: Buffer) => { tail = (tail + chunk.toString()).slice(-4 * FAILURE_LIMIT); size += chunk.length; if (size > maxBytes) finish(new Error(`${label} output too large`)); else chunks.push(chunk) })
    child.stderr.on("data", (chunk: Buffer) => { tail = (tail + chunk.toString()).slice(-4 * FAILURE_LIMIT) })
    child.on("error", error => finish(error))
    child.on("close", code => finish(code === 0 ? null : new Error(failureText(`${label} exited with ${code}: ${tail}`)), Buffer.concat(chunks).toString()))
  })
}

export const runPay = (args: string[], timeoutMs: number): Promise<string> => spawnText("pay", args, timeoutMs, `pay ${args.slice(0, 2).join(" ")}`)

export const sshStatus = (host: string): Promise<string> => spawnText("ssh", ["-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=2", "--", host, "agy status --json"], 30000, `ssh ${host}`, 1024 * 1024)