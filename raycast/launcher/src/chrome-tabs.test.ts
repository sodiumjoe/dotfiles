import { expect, test } from "vitest";
import { collectTabs, collectWindows, pickFocusTarget, pickWindow } from "../assets/chrome-tabs.js";

const snapshot = {
  windowIds: ["1", "2"],
  modes: ["normal", "incognito"],
  givenNames: ["[CLIMATE]", "[SECRET]"],
  tabIds: [["11", "12"], ["21"]],
  titles: [["A", "B"], ["Secret"]],
  urls: [["https://a.com/", "https://b.com/"], ["https://secret.com/"]],
};

test("collects tabs from normal windows only", () =>
  expect(collectTabs(snapshot).map((t) => t.url)).toEqual(["https://a.com/", "https://b.com/"]));

test("skips a window whose arrays differ in length", () =>
  expect(collectTabs({ ...snapshot, modes: ["normal", "normal"], urls: [["https://a.com/"], ["https://secret.com/"]] }).map((t) => t.tabId)).toEqual(["21"]));

const windows = [
  { id: "1", tabs: [{ id: "11", url: "https://mail.google.com/#inbox/abc" }, { id: "12", url: "https://b.com/" }] },
  { id: "2", tabs: [{ id: "21", url: "https://c.com/page" }] },
];

test("focuses the exact tab", () =>
  expect(pickFocusTarget({ windowId: "1", tabId: "12", url: "https://b.com/" }, windows)).toEqual({ windowId: "1", tabId: "12" }));

test("focuses another tab with the same URL when the listed one is gone", () =>
  expect(pickFocusTarget({ windowId: "9", tabId: "99", url: "https://c.com/page" }, windows)).toEqual({ windowId: "2", tabId: "21" }));

test("focuses the same tab after it navigated within the same site", () =>
  expect(pickFocusTarget({ windowId: "1", tabId: "11", url: "https://mail.google.com/#inbox" }, windows)).toEqual({ windowId: "1", tabId: "11" }));

test("does not focus a reused tab id on a different site", () =>
  expect(pickFocusTarget({ windowId: "1", tabId: "12", url: "https://other.com/" }, windows)).toBeNull());

test("returns null when nothing matches", () =>
  expect(pickFocusTarget({ windowId: "7", tabId: "77", url: "https://none.com/" }, windows)).toBeNull());

test("lists named normal windows with their tab counts", () =>
  expect(collectWindows({ ...snapshot, windowIds: ["1", "2", "3"], modes: ["normal", "incognito", "normal"], givenNames: ["[CLIMATE]", "[SECRET]", ""], tabIds: [["11", "12"], ["21"], ["31"]], titles: [["A", "B"], ["S"], ["C"]], urls: [["a", "b"], ["s"], ["c"]] })).toEqual([
    { windowId: "1", name: "[CLIMATE]", tabCount: 2 },
  ]));

test("lists no windows when the window lists differ in length", () =>
  expect(collectWindows({ ...snapshot, givenNames: ["[CLIMATE]"] })).toEqual([]));

const named = [
  { id: "1", name: "[CLIMATE]" },
  { id: "2", name: "[PERF]" },
];

test("picks the window with the same id and name", () => expect(pickWindow({ windowId: "2", name: "[PERF]" }, named)).toBe("2"));

test("picks the window with the same name when the id changed", () =>
  expect(pickWindow({ windowId: "9", name: "[CLIMATE]" }, named)).toBe("1"));

test("does not pick a reused id with a different name", () =>
  expect(pickWindow({ windowId: "2", name: "[GONE]" }, named)).toBeNull());