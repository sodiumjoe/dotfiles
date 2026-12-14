import { expect, test } from "vitest";
import { buildItems, groupSections } from "./items";
import { tabKeywords } from "./tabs";

const tab = { windowId: "1", tabId: "2", title: "Board", url: "https://jira.corp.stripe.com/b" };
const cmd = { title: "Switch Windows", deeplink: "raycast://a/b/c", keywords: ["windows"] };
const win = { windowId: "5", name: "[CLIMATE]", tabCount: 3 };
const chrome = { name: "Chrome", path: "/Applications/Google Chrome.app", bundleId: "com.google.Chrome" };

test("ids per kind", () =>
  expect(buildItems({ apps: [chrome, { name: "Foo", path: "/Applications/Foo.app" }], tabs: [tab], commands: [cmd], windows: [] }).map((i) => i.id)).toEqual([
    "app:com.google.Chrome",
    "app:/Applications/Foo.app",
    "tab:https://jira.corp.stripe.com/b",
    "command:raycast://a/b/c",
  ]));

test("app item fields", () => {
  const item = buildItems({ apps: [chrome], tabs: [], commands: [], windows: [] })[0];
  expect(item).toMatchObject({ section: "Applications", title: "Chrome", keywords: ["com", "google", "Chrome"] });
  expect(item.subtitle).toBeUndefined();
});

test("drops a second app with the same bundle id", () =>
  expect(buildItems({ apps: [chrome, { ...chrome, path: "/Applications/Other.app" }], tabs: [], commands: [], windows: [] }).map((i) => i.id)).toEqual([
    "app:com.google.Chrome",
  ]));

test("tab item fields", () =>
  expect(buildItems({ apps: [], tabs: [tab], commands: [], windows: [] })[0]).toMatchObject({
    section: "Chrome Tabs",
    title: "Board",
    subtitle: "jira.corp.stripe.com",
    keywords: tabKeywords(tab.url),
  }));

test("command item keeps keywords", () =>
  expect(buildItems({ apps: [], tabs: [], commands: [cmd], windows: [] })[0]).toMatchObject({ section: "Commands", title: "Switch Windows", keywords: ["windows"] }));

test("sections in fixed order, input order kept, empty omitted", () => {
  const items = buildItems({ apps: [], tabs: [tab, { ...tab, tabId: "3", url: "https://b.com" }], commands: [cmd], windows: [] });
  expect(groupSections([items[2], items[1], items[0]]).map((s) => [s.title, s.items.map((i) => i.id)])).toEqual([
    ["Chrome Tabs", ["tab:https://b.com", "tab:https://jira.corp.stripe.com/b"]],
    ["Commands", ["command:raycast://a/b/c"]],
  ]);
});

test("window item fields", () =>
  expect(buildItems({ apps: [], tabs: [], commands: [], windows: [win, { ...win, windowId: "6", name: "[ONE]", tabCount: 1 }] }).map((i) => [i.id, i.section, i.title, i.subtitle])).toEqual([
    ["window:[CLIMATE]", "Chrome Windows", "[CLIMATE]", "3 tabs"],
    ["window:[ONE]", "Chrome Windows", "[ONE]", "1 tab"],
  ]));

test("sections order windows, tabs, applications, commands", () => {
  const items = buildItems({ apps: [chrome], tabs: [tab], commands: [cmd], windows: [win] });
  expect(groupSections([...items].reverse()).map((s) => s.title)).toEqual(["Chrome Windows", "Chrome Tabs", "Applications", "Commands"]);
});