import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { createContext, Script } from "node:vm"
import { createDialogRunner, DIALOG_SCRIPT, type DialogContent, type DialogHandle } from "../src/hosts/permission-dialog.js"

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

function scriptPath(): string {
  return join(mkdtempSync(join(tmpdir(), "agency-dialog-")), "permission-dialog.js")
}

function showDialog(content: DialogContent, spawn: never, path = scriptPath()): DialogHandle {
  return createDialogRunner(path, spawn)(content)
}

const content: DialogContent = { title: "Agency secret-title", body: "Bash: ls", buttons: ["1  Yes", "2  Always", "3  No"] }

test("the script runs from a private file and the content goes on stdin", () => {
  const { calls, spawn } = fakeSpawn()
  const path = scriptPath()
  showDialog(content, spawn, path)
  assert.equal(calls[0]!.file, "/usr/bin/osascript")
  assert.deepEqual(calls[0]!.args, ["-l", "JavaScript", path])
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.equal(readFileSync(path, "utf8"), DIALOG_SCRIPT)
  assert.deepEqual(calls[0]!.written, [JSON.stringify(content)])
  assert.equal(calls[0]!.ended, true)
  assert.equal(DIALOG_SCRIPT.includes("secret-title"), false)
  assert.equal(readFileSync(path, "utf8").includes("secret-title"), false)
  assert.equal(calls[0]!.args.some(arg => arg.includes("secret-title")), false)
})

test("the script builds its own window instead of an NSAlert and still reads stdin", () => {
  assert.equal(DIALOG_SCRIPT.includes("NSAlert"), false)
  assert.equal(DIALOG_SCRIPT.includes("runModalForWindow"), true)
  assert.equal(DIALOG_SCRIPT.includes("stopModalWithCode"), true)
  assert.equal(DIALOG_SCRIPT.includes("fileHandleWithStandardInput"), true)
  assert.equal(DIALOG_SCRIPT.includes("sendEvent"), false)
  assert.equal(DIALOG_SCRIPT.includes("ObjC.super"), false)
  assert.equal(DIALOG_SCRIPT.includes("selectable = false"), true)
  assert.equal(DIALOG_SCRIPT.includes("selectable = true"), false)
  assert.equal(DIALOG_SCRIPT.includes('"performKeyEquivalent:"'), true)
})

test("the script parses as JavaScript", () => {
  assert.doesNotThrow(() => new Script(DIALOG_SCRIPT, { filename: "permission-dialog.js" }))
})

test("long content still goes on stdin", () => {
  const { calls, spawn } = fakeSpawn()
  const path = scriptPath()
  const long = { ...content, body: "x".repeat(5000) }
  showDialog(long, spawn, path)
  assert.deepEqual(calls[0]!.args, ["-l", "JavaScript", path])
  assert.deepEqual(calls[0]!.written, [JSON.stringify(long)])
})

test("a stale script file is rewritten", () => {
  const { calls, spawn } = fakeSpawn()
  const path = scriptPath()
  writeFileSync(path, "stale script", { mode: 0o644 })
  showDialog(content, spawn, path)
  assert.equal(readFileSync(path, "utf8"), DIALOG_SCRIPT)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.equal(calls.length, 1)
})

test("a script file that can't be written rejects without spawning", async () => {
  const { calls, spawn } = fakeSpawn()
  const missing = showDialog(content, spawn, join(scriptPath(), "..", "nowhere", "permission-dialog.js"))
  await assert.rejects(missing.result, (error: Error) => {
    assert.match(error.message, /permission dialog script/)
    assert.equal(error.message.includes("secret-title"), false)
    return true
  })
  const readOnly = join(mkdtempSync(join(tmpdir(), "agency-dialog-")), "locked")
  mkdirSync(readOnly)
  chmodSync(readOnly, 0o500)
  try {
    if (process.getuid?.() !== 0) await assert.rejects(showDialog(content, spawn, join(readOnly, "permission-dialog.js")).result)
  } finally {
    chmodSync(readOnly, 0o700)
  }
  assert.equal(calls.length, 0)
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

test("a ten-button dialog accepts 10 and rejects 11", async () => {
  const { calls, spawn } = fakeSpawn()
  const ten = { ...content, buttons: Array.from({ length: 10 }, (_, n) => n + 1 + "  Option " + n) }
  const chosen = showDialog(ten, spawn)
  const outside = showDialog(ten, spawn)
  calls[0]!.callback(null, "10\n", "")
  calls[1]!.callback(null, "11\n", "")
  assert.equal(await chosen.result, 10)
  await assert.rejects(outside.result)
})

test("the script's keys pick buttons 1 to 9 and only up to the button count, and Escape stops outside the button tags", () => {
  const subclasses = new Map<string, Record<string, { implementation(...args: unknown[]): unknown }>>(), stops: number[] = []
  const context = createContext({ ObjC: { import() {}, registerSubclass(spec: { name: string; methods: Record<string, { implementation(...args: unknown[]): unknown }> }) { subclasses.set(spec.name, spec.methods) } },
    $: { NSEventModifierFlagCommand: 1 << 20, NSEventModifierFlagControl: 1 << 18, NSEventModifierFlagOption: 1 << 19, NSApplication: { sharedApplication: { stopModalWithCode(code: number) { stops.push(code) } } } } })
  new Script(DIALOG_SCRIPT).runInContext(context)
  const press = (key: string, count: number) => {
    new Script("count = " + count).runInContext(context)
    return subclasses.get("AgencyDialogKeys")!["performKeyEquivalent:"]!.implementation({ modifierFlags: 0, charactersIgnoringModifiers: { js: key } })
  }
  assert.deepEqual(["1", "9", "0"].map(key => press(key, 12)), [true, true, false])
  assert.deepEqual(["3", "4", "\u001b"].map(key => press(key, 3)), [true, false, true])
  assert.deepEqual(stops.slice(0, 3), [1, 9, 3])
  assert.equal(stops.length, 4)
  assert.ok(stops[3]! < 1, "Escape stops with a code outside the button tags 1..n")
})

type Fake = { kind: string; frame: { origin: { x: number; y: number }; size: { width: number; height: number } }; subviews: Fake[]; documentView?: Fake; scrolled?: { x: number; y: number }; title?: string; string?: string }
function layout(buttons: number): { view: Fake; height: number } {
  const object = (kind: string): Fake => {
    const target: Fake & Record<string, unknown> = { kind, frame: { origin: { x: 0, y: 0 }, size: { width: 0, height: 0 } }, subviews: [] }
    Object.assign(target, {
      initWithFrame(rect: Fake["frame"]) { target.frame = rect; return proxy },
      setFrameSize(size: Fake["frame"]["size"]) { target.frame = { ...target.frame, size } },
      setFrameOrigin(origin: Fake["frame"]["origin"]) { target.frame = { ...target.frame, origin } },
      setFrame(rect: Fake["frame"]) { target.frame = rect },
      addSubview(view: Fake) { target.subviews.push(view) },
      scrollPoint(point: { x: number; y: number }) { target.scrolled = point },
      contentSize: { width: 465, height: 0 },
    })
    if (kind !== "NSTextContainer") target.textContainer = object("NSTextContainer")
    const proxy: Fake = new Proxy(target, { get(object, key) {
      if (key === "sizeToFit") {
        if (typeof object.title === "string") object.frame = { ...object.frame, size: { width: 100, height: 24 } }
        if (typeof object.string === "string") object.frame = { ...object.frame, size: { width: object.frame.size.width, height: 40 } }
        return undefined
      }
      if (key === "init") return proxy
      return key in object ? Reflect.get(object, key) : () => undefined
    } })
    return proxy
  }
  const $ = new Proxy({ NSMakeRect: (x: number, y: number, width: number, height: number) => ({ origin: { x, y }, size: { width, height } }), NSMakePoint: (x: number, y: number) => ({ x, y }), NSMakeSize: (width: number, height: number) => ({ width, height }) } as Record<string, unknown>,
    { get: (base, key) => key in base ? base[key as string] : { get alloc() { return object(String(key)) }, systemFontOfSize() { return null }, sharedApplication: {} } })
  const context = createContext({ ObjC: { import() {}, registerSubclass() {} }, $ })
  new Script(DIALOG_SCRIPT).runInContext(context)
  const built = (context.build as (content: DialogContent) => { view: Fake; height: number })({ title: "t", body: "b", buttons: Array.from({ length: buttons }, (_, n) => n + 1 + "  Option " + n) })
  return { view: built.view, height: built.height }
}

test("the script stacks up to the 420 pt limit in the window and scrolls a taller stack", () => {
  const twelve = layout(12), shown = twelve.view.subviews.filter(view => view.kind === "NSButton")
  assert.equal(shown.length, 12)
  assert.equal(twelve.view.subviews.some(view => view.kind === "NSScrollView"), false)
  assert.equal(twelve.height, 20 + 40 + 8 + 12 * 24 + 11 * 8 + 20)
  assert.deepEqual(shown.map(button => button.frame.origin.y), Array.from({ length: 12 }, (_, n) => 20 + (11 - n) * 32))
  const twenty = layout(20), scroll = twenty.view.subviews.find(view => view.kind === "NSScrollView")!
  assert.equal(twenty.height, 20 + 40 + 8 + 420 + 20)
  assert.deepEqual(scroll.frame, { origin: { x: 20, y: 20 }, size: { width: 480, height: 420 } })
  const holder = scroll.documentView!, rows = 20 * 24 + 19 * 8
  assert.equal(holder.subviews.length, 20)
  assert.deepEqual(holder.subviews.map(button => button.frame.origin), Array.from({ length: 20 }, (_, n) => ({ x: 0, y: rows - 24 - n * 32 })))
  assert.deepEqual(holder.scrolled, { x: 0, y: rows - 420 })
  assert.equal(twenty.view.subviews.some(view => view.kind === "NSButton"), false)
})