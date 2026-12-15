import { execFile, type ExecFileException } from "node:child_process"
import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs"

export type DialogContent = { title: string; body: string; buttons: string[] }
export type DialogHandle = { result: Promise<number | null>; close(): void }

export const DIALOG_SCRIPT = `ObjC.import("Foundation")
ObjC.import("AppKit")
let choices = null
let count = 0
ObjC.registerSubclass({ name: "AgencyDigitKeys", superclass: "NSView", methods: {
  "performKeyEquivalent:": { types: ["bool", ["id"]], implementation: function (event) {
    const key = event.charactersIgnoringModifiers.js
    if (key === "\\u001b") {
      $.NSApplication.sharedApplication.abortModal
      return true
    }
    const index = Number(key) - 1
    if (!choices || !Number.isInteger(index) || index < 0 || index >= count) return false
    choices.objectAtIndex(index).performClick(null)
    return true
  } },
} })
function run() {
  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
  const text = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding).js
  const content = JSON.parse(text)
  const app = $.NSApplication.sharedApplication
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory)
  const alert = $.NSAlert.alloc.init
  alert.messageText = content.title
  alert.informativeText = content.body
  content.buttons.forEach(name => alert.addButtonWithTitle(name))
  choices = alert.buttons
  count = content.buttons.length
  alert.accessoryView = $.AgencyDigitKeys.alloc.initWithFrame($.NSMakeRect(0, 0, 1, 1))
  alert.window.level = $.NSFloatingWindowLevel
  alert.layout
  app.activateIgnoringOtherApps(true)
  const response = alert.runModal
  if (response === $.NSModalResponseAbort) return ""
  return String(response - $.NSAlertFirstButtonReturn + 1)
}`

function failureMessage(error: ExecFileException, stderr: unknown): string {
  const detail = String(stderr ?? "").trim().slice(0, 500)
  return "osascript failed: exit " + (error.code ?? "none") + ", signal " + (error.signal ?? "none") + ", killed " + (error.killed ? "yes" : "no") + ", stderr: " + (detail || "none")
}

function ensureScript(scriptPath: string): void {
  try {
    if (readFileSync(scriptPath, "utf8") === DIALOG_SCRIPT && (statSync(scriptPath).mode & 0o777) === 0o600) return
  } catch {}
  writeFileSync(scriptPath, DIALOG_SCRIPT, { mode: 0o600 })
  chmodSync(scriptPath, 0o600)
}

export function createDialogRunner(scriptPath: string, spawn: typeof execFile = execFile): (content: DialogContent) => DialogHandle {
  return content => showDialog(content, scriptPath, spawn)
}

function showDialog(content: DialogContent, scriptPath: string, spawn: typeof execFile): DialogHandle {
  try {
    ensureScript(scriptPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return { result: Promise.reject(new Error("could not write the permission dialog script: " + (code ?? "unknown error"))), close() {} }
  }
  let closed = false
  let child: { kill(signal?: NodeJS.Signals): boolean; stdin?: { end(chunk: string): unknown; on?(event: "error", listener: () => void): unknown } | null } | undefined
  const result = new Promise<number | null>((resolve, reject) => {
    child = spawn("/usr/bin/osascript", ["-l", "JavaScript", scriptPath], (error, stdout, stderr) => {
      if (closed) return resolve(null)
      if (error) return reject(new Error(failureMessage(error, stderr)))
      const text = String(stdout).trim()
      if (text === "") return resolve(null)
      const number = /^\d+$/.test(text) ? Number(text) : 0
      if (number < 1 || number > content.buttons.length) return reject(new Error("osascript printed an unexpected answer: " + text.slice(0, 40)))
      resolve(number)
    })
  })
  const input = child?.stdin
  input?.on?.("error", () => {})
  try {
    input?.end(JSON.stringify(content))
  } catch {}
  return {
    result,
    close() {
      if (closed) return
      closed = true
      child?.kill("SIGTERM")
    },
  }
}