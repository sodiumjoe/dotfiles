import assert from "node:assert/strict"
import test from "node:test"
import { DIALOG_SCRIPT, showDialog, type DialogContent } from "../src/hosts/permission-dialog.js"

type Callback = (error: Error | null, stdout: string, stderr: string) => void

function fakeSpawn() {
  const calls: { file: string; args: string[]; callback: Callback; killed: string[] }[] = []
  const spawn = ((file: string, args: string[], ...rest: unknown[]) => {
    const callback = rest[rest.length - 1] as Callback
    const call = { file, args, callback, killed: [] as string[] }
    calls.push(call)
    return { kill(signal: string) { call.killed.push(signal); return true } }
  }) as never
  return { calls, spawn }
}

const content: DialogContent = { title: "Agency secret-title", body: "Bash: ls", buttons: ["1  Yes", "2  Always", "3  No"] }

test("the content goes in as one JSON argument, never into the script", () => {
  const { calls, spawn } = fakeSpawn()
  showDialog(content, spawn)
  assert.equal(calls[0]!.file, "/usr/bin/osascript")
  assert.deepEqual(calls[0]!.args, ["-l", "JavaScript", "-e", DIALOG_SCRIPT, JSON.stringify(content)])
  assert.equal(DIALOG_SCRIPT.includes("secret-title"), false)
})

test("stdout 3 resolves 3 and an empty line resolves null", async () => {
  const { calls, spawn } = fakeSpawn()
  const chosen = showDialog(content, spawn)
  const dismissed = showDialog(content, spawn)
  calls[0]!.callback(null, "3\n", "")
  calls[1]!.callback(null, "\n", "")
  assert.equal(await chosen.result, 3)
  assert.equal(await dismissed.result, null)
})

test("a failed osascript rejects the result and close kills the process", async () => {
  const { calls, spawn } = fakeSpawn()
  const failed = showDialog(content, spawn)
  calls[0]!.callback(Object.assign(new Error("exit 1"), { code: 1 }), "", "boom")
  await assert.rejects(failed.result)
  const closed = showDialog(content, spawn)
  closed.close()
  assert.deepEqual(calls[1]!.killed, ["SIGTERM"])
  calls[1]!.callback(null, "1\n", "")
  assert.equal(await closed.result, null)
})

test("output outside the button range rejects", async () => {
  const { calls, spawn } = fakeSpawn()
  const handle = showDialog(content, spawn)
  calls[0]!.callback(null, "7\n", "")
  await assert.rejects(handle.result)
  const text = showDialog(content, spawn)
  calls[1]!.callback(null, "yes\n", "")
  await assert.rejects(text.result)
})