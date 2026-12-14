import { expect, test } from "vitest";
import { buildItems, groupSections } from "./items";
import { tabKeywords } from "./tabs";

const tab = { windowId: "1", tabId: "2", title: "Board", url: "https://jira.corp.stripe.com/b" };
const cmd = { title: "Switch Windows", deeplink: "raycast://a/b/c", keywords: ["windows"] };
const chrome = { name: "Chrome", path: "/Applications/Google Chrome.app", bundleId: "com.google.Chrome" };

test("ids per kind", () =>
  expect(buildItems([chrome, { name: "Foo", path: "/Applications/Foo.app" }], [tab], [cmd]).map((i) => i.id)).toEqual([
    "app:com.google.Chrome",
    "app:/Applications/Foo.app",
    "tab:https://jira.corp.stripe.com/b",
    "command:raycast://a/b/c",
  ]));

test("app item fields", () => {
  const item = buildItems([chrome], [], [])[0];
  expect(item).toMatchObject({ section: "Applications", title: "Chrome", keywords: ["com", "google", "Chrome"] });
  expect(item.subtitle).toBeUndefined();
});

test("drops a second app with the same bundle id", () =>
  expect(buildItems([chrome, { ...chrome, path: "/Applications/Other.app" }], [], []).map((i) => i.id)).toEqual([
    "app:com.google.Chrome",
  ]));

test("tab item fields", () =>
  expect(buildItems([], [tab], [])[0]).toMatchObject({
    section: "Chrome Tabs",
    title: "Board",
    subtitle: "jira.corp.stripe.com",
    keywords: tabKeywords(tab.url),
  }));

test("command item keeps keywords", () =>
  expect(buildItems([], [], [cmd])[0]).toMatchObject({ section: "Commands", title: "Switch Windows", keywords: ["windows"] }));

test("sections in fixed order, input order kept, empty omitted", () => {
  const items = buildItems([], [tab, { ...tab, tabId: "3", url: "https://b.com" }], [cmd]);
  expect(groupSections([items[2], items[1], items[0]]).map((s) => [s.title, s.items.map((i) => i.id)])).toEqual([
    ["Chrome Tabs", ["tab:https://b.com", "tab:https://jira.corp.stripe.com/b"]],
    ["Commands", ["command:raycast://a/b/c"]],
  ]);
});