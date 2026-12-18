import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { runTests } from "./test-run.js"

export type TestGroup = "workflows"
const files = ["models", "live-requests", "live-restore", "live-roster", "live-settings", "live-acp", "live-remote", "live-cli", "live-handoff", "switch", "editor-contract", "index-migration", "agent-index", "event-log", "private-socket", "session-files", "parent-watch", "live-state", "agent-startup", "agent-process", "claude-provider", "acp-startup-updates", "acp-endpoint", "acp-permissions", "acp-child-permissions", "input-json", "live-process", "turns", "build-digest", "restart", "excerpt", "host-router", "host-inventory", "remote-rosters", "remote-requests", "remote-listing", "pay-listing", "attention", "entry-editor", "delegation-outbox", "delegation-recorder", "delegation-checkout", "delegation-box", "delegation-offers", "delegation-offer-store", "delegation-coordinator", "delegation-entry", "delegation-pool", "names-store", "focus-times", "session-projects", "names-hub", "names-index", "host-role", "names-naming", "messaging-model", "messaging-records", "messaging-queues", "messaging-exchange", "messaging-delivery", "messaging-commands", "messaging-handling", "messaging-lifecycle", "messaging-mover", "messaging-upward", "messaging-attribution", "messaging-pass-through", "option-order", "permission-dialog", "permission-dialogs"]
const workerFiles = files.map(file => "dist/test/" + file + ".test.js")
const cwd = fileURLToPath(new URL("../../", import.meta.url))
const manifest = JSON.parse(await readFile(new URL("../build-manifest.json", import.meta.url), "utf8"))
const run = await runTests({ group: "workflows", cwd, workerFiles, revision: manifest.sourceRevision,
  command: [process.execPath, "--import=" + new URL("../test/fixtures/run-boundary.js", import.meta.url).href, "--test", "--test-concurrency=4", ...workerFiles],
  ...(process.env.AGENCY_TEST_EVIDENCE_PARENT ? { evidenceParent: process.env.AGENCY_TEST_EVIDENCE_PARENT } : {}) })
process.stderr.write("test result: " + run.root + "/result.json (" + run.result.state + ")\n")
process.exitCode = run.code