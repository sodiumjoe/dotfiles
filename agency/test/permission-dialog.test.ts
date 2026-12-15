import assert from "node:assert/strict"
import test from "node:test"
import { DIALOG_SCRIPT, showDialog, type DialogContent } from "../src/hosts/permission-dialog.js"

type Callback = (error: Error | null, stdout: string, stderr: string) => void

function fakeSpawn() {
  const calls: { file: string; args: string[]; callback: Callback; killed: string[]; written: string[]; ended: boolean }[] = []
  const spawn = ((file: string, args: string[], ...rest: unknown[]) => {
    const callback = rest[rest.length - 1] as Callback
    const call = { file, args, callback, killed: [] as string[], written: [] as string[], ended: false }
    calls.push(call)
    const stdin = {
      end(chunk?: string) {
        if (chunk !== undefined) call.written.push(chunk)
        call.ended = true
      },
    }
    return { stdin, kill(signal: string) { call.killed.push(signal); return true } }
  }) as never
  return { calls, spawn }
}

const content: DialogContent = { title: "Agency secret-title", body: "Bash: ls", buttons: ["1  Yes", "2  Always", "3  No"] }

test("the content goes in on stdin, never into the script or the arguments", () => {
  const { calls, spawn } = fakeSpawn()
  showDialog(content, spawn)
  assert.equal(calls[0]!.file, "/usr/bin/osascript")
  assert.deepEqual(calls[0]!.args, ["-l", "JavaScript", "-e", DIALOG_SCRIPT])
  assert.deepEqual(calls[0]!.written, [JSON.stringify(content)])
  assert.equal(calls[0]!.ended, true)
  assert.equal(DIALOG_SCRIPT.includes("secret-title"), false)
  assert.equal(calls[0]!.args.some(arg => arg.includes("secret-title")), false)
})

test("long content still goes on stdin", () => {
  const { calls, spawn } = fakeSpawn()
  const long = { ...content, body: "x".repeat(5000) }
  showDialog(long, spawn)
  assert.deepEqual(calls[0]!.args, ["-l", "JavaScript", "-e", DIALOG_SCRIPT])
  assert.deepEqual(calls[0]!.written, [JSON.stringify(long)])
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

test("a failed osascript reports its exit code, signal and stderr but not the command line", async () => {
  const { calls, spawn } = fakeSpawn()
  const message = "Command failed: /usr/bin/osascript -l JavaScript -e " + DIALOG_SCRIPT + " {\"title\":\"secret title\"}"
  const silent = showDialog(content, spawn)
  calls[0]!.callback(Object.assign(new Error(message), { code: 1, signal: null }), "", "")
  await assert.rejects(silent.result, (error: Error) => {
    assert.match(error.message, /exit 1/)
    assert.equal(error.message.includes("secret title"), false)
    assert.equal(error.message.includes("Command failed"), false)
    return true
  })
  const killed = showDialog(content, spawn)
  calls[1]!.callback(Object.assign(new Error(message), { code: null, signal: "SIGTERM", killed: true }), "", "boom")
  await assert.rejects(killed.result, (error: Error) => {
    assert.match(error.message, /SIGTERM/)
    assert.match(error.message, /killed/)
    assert.match(error.message, /boom/)
    assert.equal(error.message.includes("Command failed"), false)
    return true
  })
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