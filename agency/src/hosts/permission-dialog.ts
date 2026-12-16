import { execFile, type ExecFileException } from "node:child_process"
import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs"

export type DialogContent = { title: string; body: string; buttons: string[] }
export type DialogHandle = { result: Promise<number | null>; close(): void }

export const DIALOG_SCRIPT = `ObjC.import("Foundation")
ObjC.import("AppKit")
const MARGIN = 20, GAP = 8, WIDTH = 480, MIN_BUTTON = 80, MAX_BODY = 300, MAX_STACK = 420, ABORT = 100
const MODIFIERS = Number($.NSEventModifierFlagCommand) | Number($.NSEventModifierFlagControl) | Number($.NSEventModifierFlagOption)
let count = 0
let target = null
function stop(code) {
  $.NSApplication.sharedApplication.stopModalWithCode(code)
}
ObjC.registerSubclass({ name: "AgencyDialogTarget", superclass: "NSObject", methods: {
  "choose:": { types: ["void", ["id"]], implementation: function (sender) {
    stop(Number(sender.tag))
  } },
} })
ObjC.registerSubclass({ name: "AgencyDialogKeys", superclass: "NSView", methods: {
  "acceptsFirstResponder": { types: ["bool", []], implementation: function () {
    return true
  } },
  "performKeyEquivalent:": { types: ["bool", ["id"]], implementation: function (event) {
    if ((Number(event.modifierFlags) & MODIFIERS) !== 0) return false
    const key = event.charactersIgnoringModifiers.js
    if (key === "\\u001b") {
      stop(ABORT)
      return true
    }
    const number = /^[1-9]$/.test(key) ? Number(key) : 0
    if (number < 1 || number > count) return false
    stop(number)
    return true
  } },
} })
function bodyView(text) {
  const view = $.NSTextView.alloc.initWithFrame($.NSMakeRect(0, 0, WIDTH, 0))
  view.editable = false
  view.selectable = false
  view.drawsBackground = false
  view.verticallyResizable = true
  view.horizontallyResizable = false
  view.setMinSize($.NSMakeSize(0, 0))
  view.setMaxSize($.NSMakeSize(WIDTH, 10000000))
  view.textContainer.lineFragmentPadding = 0
  view.textContainer.setContainerSize($.NSMakeSize(WIDTH, 10000000))
  view.textContainer.widthTracksTextView = true
  view.string = text
  view.font = $.NSFont.systemFontOfSize($.NSFont.systemFontSize)
  view.sizeToFit
  return view
}
function buttonView(title, index) {
  const button = $.NSButton.alloc.initWithFrame($.NSMakeRect(0, 0, MIN_BUTTON, 24))
  button.setButtonType(Number($.NSButtonTypeMomentaryPushIn))
  button.bezelStyle = Number($.NSBezelStyleRounded)
  button.lineBreakMode = Number($.NSLineBreakByTruncatingMiddle)
  button.title = title
  button.tag = index + 1
  button.target = target
  button.action = "choose:"
  if (index === 0) button.keyEquivalent = "\\r"
  button.sizeToFit
  const size = button.frame.size
  button.setFrameSize($.NSMakeSize(Math.min(Math.max(Math.ceil(size.width), MIN_BUTTON), WIDTH), Math.ceil(size.height)))
  return button
}
function build(content) {
  count = content.buttons.length
  target = $.AgencyDialogTarget.alloc.init
  const text = bodyView(content.body)
  const buttons = content.buttons.map(buttonView)
  const full = Math.ceil(text.frame.size.height)
  const bodyHeight = Math.min(full, MAX_BODY)
  const rows = buttons.reduce((total, button) => total + Number(button.frame.size.height), 0) + (count - 1) * GAP
  const stack = Math.min(rows, MAX_STACK)
  const width = WIDTH + 2 * MARGIN, height = MARGIN + bodyHeight + GAP + stack + MARGIN, top = MARGIN + stack + GAP
  const view = $.NSView.alloc.initWithFrame($.NSMakeRect(0, 0, width, height))
  if (full > MAX_BODY) {
    const scroll = $.NSScrollView.alloc.initWithFrame($.NSMakeRect(MARGIN, top, WIDTH, MAX_BODY))
    scroll.hasVerticalScroller = true
    scroll.drawsBackground = false
    scroll.borderType = Number($.NSNoBorder)
    const inner = scroll.contentSize.width
    text.setMaxSize($.NSMakeSize(inner, 10000000))
    text.setFrame($.NSMakeRect(0, 0, inner, full))
    text.autoresizingMask = Number($.NSViewWidthSizable)
    text.sizeToFit
    scroll.documentView = text
    view.addSubview(scroll)
  } else {
    text.setFrameOrigin($.NSMakePoint(MARGIN, top))
    view.addSubview(text)
  }
  let holder = view, left = MARGIN, y = top - GAP
  if (rows > MAX_STACK) {
    const scroll = $.NSScrollView.alloc.initWithFrame($.NSMakeRect(MARGIN, MARGIN, WIDTH, stack))
    scroll.hasVerticalScroller = true
    scroll.drawsBackground = false
    scroll.borderType = Number($.NSNoBorder)
    const inner = scroll.contentSize.width
    holder = $.NSView.alloc.initWithFrame($.NSMakeRect(0, 0, inner, rows))
    scroll.documentView = holder
    view.addSubview(scroll)
    buttons.forEach(button => button.setFrameSize($.NSMakeSize(Math.min(Number(button.frame.size.width), inner), Number(button.frame.size.height))))
    left = 0
    y = rows
  }
  buttons.forEach(button => {
    y -= Number(button.frame.size.height)
    button.setFrameOrigin($.NSMakePoint(left, y))
    holder.addSubview(button)
    y -= GAP
  })
  if (rows > MAX_STACK) holder.scrollPoint($.NSMakePoint(0, rows - stack))
  const keys = $.AgencyDialogKeys.alloc.initWithFrame($.NSMakeRect(0, 0, 1, 1))
  view.addSubview(keys)
  return { view, keys, width, height }
}
function run() {
  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
  const text = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding).js
  const content = JSON.parse(text)
  const app = $.NSApplication.sharedApplication
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory)
  const built = build(content)
  const panel = $.NSPanel.alloc.initWithContentRectStyleMaskBackingDefer($.NSMakeRect(0, 0, built.width, built.height), Number($.NSWindowStyleMaskTitled), Number($.NSBackingStoreBuffered), false)
  panel.title = content.title
  panel.level = Number($.NSFloatingWindowLevel)
  panel.hidesOnDeactivate = false
  panel.contentView = built.view
  panel.initialFirstResponder = built.keys
  panel.center
  app.activateIgnoringOtherApps(true)
  panel.makeKeyAndOrderFront(null)
  panel.makeFirstResponder(built.keys)
  const response = Number(app.runModalForWindow(panel))
  panel.orderOut(null)
  if (response === ABORT) return ""
  return String(response)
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