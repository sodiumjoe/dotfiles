import { lstat, mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

export type HostRole = "hub" | "devbox" | "standalone"

export function createHostRole(input: { root: string; enrolled(): Promise<number> }): { role(): Promise<HostRole>; marked(): Promise<boolean>; markRelayOwner(): Promise<void> } {
  const file = join(input.root, "relay-owner.json")
  const marked = async (): Promise<boolean> => {
    try { await lstat(file); return true } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error }
  }
  return {
    marked,
    role: async () => await marked() ? "devbox" : await input.enrolled() > 0 ? "hub" : "standalone",
    async markRelayOwner() {
      if (await marked() || await input.enrolled() > 0) return
      await mkdir(input.root, { recursive: true, mode: 0o700 })
      try { await writeFile(file, JSON.stringify({ version: 1, at: new Date().toISOString() }), { mode: 0o600, flag: "wx" }) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error }
    },
  }
}