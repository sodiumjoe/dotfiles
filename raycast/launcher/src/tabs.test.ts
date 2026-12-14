import { expect, test } from "vitest";
import {
  parseChrome,
  tabDomain,
  tabKeywords,
  type ChromeWindow,
  type Tab,
} from "./tabs";

const tabsOf = (tabs: unknown) =>
  parseChrome(JSON.stringify({ tabs, windows: [] })).tabs;
const windowsOf = (windows: unknown) =>
  parseChrome(JSON.stringify({ tabs: [], windows })).windows;
const t = (over: Partial<Tab> = {}): Tab => ({
  windowId: "1",
  tabId: "2",
  title: "Board",
  url: "https://jira.corp.stripe.com/browse/JIRA-1234",
  ...over,
});
const w = (over: Partial<ChromeWindow> = {}): ChromeWindow => ({
  windowId: "1",
  name: "[CLIMATE]",
  tabCount: 3,
  ...over,
});

test("parses tabs", () => expect(tabsOf([t()])).toEqual([t()]));

test("drops entries missing string fields", () =>
  expect(tabsOf([t(), { windowId: "1", title: "x" }, null])).toEqual([t()]));

test("keeps the first tab for a duplicate URL", () =>
  expect(
    tabsOf([t(), t({ windowId: "9", tabId: "8", title: "Other" })]),
  ).toEqual([t()]));

test("falls back to the URL without scheme for an empty title", () =>
  expect(tabsOf([t({ title: "" })])[0].title).toBe(
    "jira.corp.stripe.com/browse/JIRA-1234",
  ));

test("parses windows", () => expect(windowsOf([w()])).toEqual([w()]));

test("drops windows without a name or a numeric tab count", () =>
  expect(
    windowsOf([
      w(),
      w({ windowId: "2", name: "" }),
      { windowId: "3", name: "[X]", tabCount: "3" },
      null,
    ]),
  ).toEqual([w()]));

test("rejects output without tab and window lists", () =>
  expect(() => parseChrome("{}")).toThrow(
    "Chrome returned tabs in an unexpected format",
  ));

test("rejects the old array-only output", () =>
  expect(() => parseChrome("[]")).toThrow(
    "Chrome returned tabs in an unexpected format",
  ));

test("rejects invalid JSON", () =>
  expect(() => parseChrome("not json")).toThrow(
    "Chrome returned tabs in an unexpected format",
  ));

test("domain of an http URL", () =>
  expect(tabDomain("https://jira.corp.stripe.com/x")).toBe(
    "jira.corp.stripe.com",
  ));

test("domain of a chrome URL", () =>
  expect(tabDomain("chrome://settings/")).toBe("settings"));

test("domain of a file URL is the URL", () =>
  expect(tabDomain("file:///Users/moon/a.html")).toBe(
    "file:///Users/moon/a.html",
  ));

test("domain of an invalid URL is the input", () =>
  expect(tabDomain("not a url")).toBe("not a url"));

test("keywords from host and path", () =>
  expect(tabKeywords("https://jira.corp.stripe.com/browse/JIRA-1234")).toEqual([
    "jira",
    "corp",
    "stripe",
    "com",
    "browse",
    "JIRA",
    "1234",
  ]));

test("keywords decode percent-encoding and dedupe", () =>
  expect(tabKeywords("https://a.com/docs/my%20doc/docs")).toEqual([
    "com",
    "docs",
    "my",
    "doc",
  ]));

test("keywords survive malformed percent-encoding", () =>
  expect(tabKeywords("https://a.com/%E0%A4%A")).toEqual(["com", "E0", "A4"]));