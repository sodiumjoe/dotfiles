import assert from "node:assert/strict"
import test from "node:test"
import type { JsonObject } from "../src/agent/session-config.js"
import { orderOptions } from "../src/hosts/option-order.js"

const ids = (options: JsonObject[]) => options.map(option => option.optionId)

test("a plan-exit option list is ordered by kind with provider order kept within a kind", () => {
  const options: JsonObject[] = [
    { optionId: "exit-plan-clear-auto", kind: "allow_always" },
    { optionId: "exit-plan-auto", kind: "allow_always" },
    { optionId: "exit-plan-accept-edits", kind: "allow_always" },
    { optionId: "exit-plan-default", kind: "allow_once" },
    { optionId: "odd", kind: "custom" },
    { optionId: "reject", kind: "reject_once" },
  ]
  const before = structuredClone(options)
  assert.deepEqual(ids(orderOptions(options)), ["exit-plan-default", "exit-plan-clear-auto", "exit-plan-auto", "exit-plan-accept-edits", "reject", "odd"])
  assert.deepEqual(options, before)
})

test("an empty list and a list without kinds come back in provider order", () => {
  assert.deepEqual(orderOptions([]), [])
  const options: JsonObject[] = [{ optionId: "b" }, { optionId: "a" }, { optionId: "c" }]
  const ordered = orderOptions(options)
  assert.deepEqual(ids(ordered), ["b", "a", "c"])
  assert.notEqual(ordered, options)
})