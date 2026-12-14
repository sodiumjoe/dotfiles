import { expect, test } from "vitest";
import { parseTabs, tabDomain, tabKeywords, type Tab } from "./tabs";

const raw = (tabs: unknown) => JSON.stringify(tabs);
const t = (over: Partial<Tab> = {}): Tab => ({
  windowId: "1",
  tabId: "2",
  title: "Board",
  url: "https://jira.corp.stripe.com/browse/JIRA-1234",
  ...over,
});

test("parses tabs", () => expect(parseTabs(raw([t()]))).toEqual([t()]));

test("drops entries missing string fields", () =>
  expect(parseTabs(raw([t(), { windowId: "1", title: "x" }, null]))).toEqual([
    t(),
  ]));

test("keeps the first tab for a duplicate URL", () =>
  expect(
    parseTabs(raw([t(), t({ windowId: "9", tabId: "8", title: "Other" })])),
  ).toEqual([t()]));

test("falls back to the URL without scheme for an empty title", () =>
  expect(parseTabs(raw([t({ title: "" })]))[0].title).toBe(
    "jira.corp.stripe.com/browse/JIRA-1234",
  ));

test("rejects non-array output", () =>
  expect(() => parseTabs("{}")).toThrow(
    "Chrome returned tabs in an unexpected format",
  ));

test("rejects invalid JSON", () =>
  expect(() => parseTabs("not json")).toThrow(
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