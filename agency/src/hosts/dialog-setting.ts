import { join } from "node:path"
import { readPrivateJson, writePrivateJson } from "../platform/private-state.js"

const file = (persistentRoot: string): string => join(persistentRoot, "permission-dialogs.json")

export async function readDialogSetting(persistentRoot: string): Promise<boolean> {
  try {
    const saved = await readPrivateJson(file(persistentRoot)) as { enabled?: unknown } | null
    return saved?.enabled === true
  } catch { return false }
}

export async function writeDialogSetting(persistentRoot: string, enabled: boolean): Promise<void> {
  await writePrivateJson(file(persistentRoot), { enabled })
}