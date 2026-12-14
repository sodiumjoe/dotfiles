import { expect, test } from "vitest";
import { parseCommands } from "./commands";

const ok = { title: "Clipboard History", deeplink: "raycast://extensions/raycast/clipboard-history/clipboard-history" };

test("accepts entries and defaults keywords", () =>
  expect(parseCommands([ok])).toEqual({ commands: [{ ...ok, keywords: [] }], errors: [] }));

test("keeps keywords", () =>
  expect(parseCommands([{ ...ok, keywords: ["clip"] }]).commands[0].keywords).toEqual(["clip"]));

test("rejects a non-array", () =>
  expect(parseCommands({})).toEqual({ commands: [], errors: ["commands.json must be an array"] }));

test("skips an entry without a title and keeps the rest", () =>
  expect(parseCommands([{ deeplink: ok.deeplink }, { ...ok, deeplink: "raycast://x/y/z" }])).toEqual({
    commands: [{ title: ok.title, deeplink: "raycast://x/y/z", keywords: [] }],
    errors: ["Entry 1: title must be a non-empty string"],
  }));

test("rejects a deeplink that is not a raycast URL", () =>
  expect(parseCommands([{ ...ok, deeplink: "https://x" }]).errors).toEqual([
    'Entry 1: deeplink must start with "raycast://"',
  ]));

test("rejects non-string keywords", () =>
  expect(parseCommands([{ ...ok, keywords: [1] }]).errors).toEqual(["Entry 1: keywords must be a list of strings"]));

test("skips a duplicate deeplink", () => expect(parseCommands([ok, ok]).errors).toEqual(["Entry 2: duplicate deeplink"]));