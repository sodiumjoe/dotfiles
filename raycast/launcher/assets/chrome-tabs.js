#!/usr/bin/osascript -l JavaScript

function runningApp(name) {
  try {
    const app = Application(name);
    return app.running() ? app : null;
  } catch (error) {
    return null;
  }
}

function collectTabs({ windowIds, modes, tabIds, titles, urls }) {
  const tabs = [];
  if (
    [modes, tabIds, titles, urls].some(
      (list) => list.length !== windowIds.length,
    )
  )
    return tabs;
  for (let w = 0; w < windowIds.length; w++) {
    if (modes[w] !== "normal") continue;
    const ids = tabIds[w];
    if (titles[w].length !== ids.length || urls[w].length !== ids.length)
      continue;
    for (let t = 0; t < ids.length; t++) {
      tabs.push({
        windowId: String(windowIds[w]),
        tabId: String(ids[t]),
        title: titles[w][t] || "",
        url: urls[w][t] || "",
      });
    }
  }
  return tabs;
}

function collectWindows({ windowIds, modes, givenNames, tabIds }) {
  if ([modes, givenNames, tabIds].some((list) => list.length !== windowIds.length)) return [];
  const windows = [];
  for (let w = 0; w < windowIds.length; w++) {
    const name = (givenNames[w] || "").trim();
    if (modes[w] !== "normal" || name === "") continue;
    windows.push({ windowId: String(windowIds[w]), name, tabCount: tabIds[w].length });
  }
  return windows;
}

function pickWindow(target, windows) {
  const same = windows.find((w) => w.id === target.windowId && w.name === target.name);
  if (same) return same.id;
  const byName = windows.find((w) => w.name === target.name);
  return byName ? byName.id : null;
}

function origin(url) {
  const match = /^[a-z][\w+.-]*:\/\/[^/?#]*/i.exec(url || "");
  return match ? match[0].toLowerCase() : null;
}

function pickFocusTarget(target, windows) {
  const all = windows.flatMap((w) =>
    w.tabs.map((tab) => ({ windowId: w.id, tabId: tab.id, url: tab.url })),
  );
  const same = all.find(
    (tab) => tab.windowId === target.windowId && tab.tabId === target.tabId,
  );
  if (same && same.url === target.url)
    return { windowId: same.windowId, tabId: same.tabId };
  const byUrl = all.find((tab) => tab.url === target.url);
  if (byUrl) return { windowId: byUrl.windowId, tabId: byUrl.tabId };
  const targetOrigin = origin(target.url);
  if (same && targetOrigin && origin(same.url) === targetOrigin)
    return { windowId: same.windowId, tabId: same.tabId };
  return null;
}

function snapshot(app) {
  return {
    windowIds: app.windows.id(),
    modes: app.windows.mode(),
    givenNames: app.windows.givenName(),
    tabIds: app.windows.tabs.id(),
    titles: app.windows.tabs.title(),
    urls: app.windows.tabs.url(),
  };
}

function normalWindows(app) {
  return groupByWindow(collectTabs(snapshot(app)));
}

function groupByWindow(tabs) {
  const windows = [];
  for (const tab of tabs) {
    let window = windows.find((w) => w.id === tab.windowId);
    if (!window) windows.push((window = { id: tab.windowId, tabs: [] }));
    window.tabs.push({ id: tab.tabId, url: tab.url });
  }
  return windows;
}

function focus(app, target) {
  const found = pickFocusTarget(target, normalWindows(app));
  if (!found) return "missing";
  try {
    const window = app.windows.byId(Number(found.windowId));
    const tabIndex = window.tabs.id().map(String).indexOf(found.tabId);
    if (tabIndex < 0) return "missing";
    window.visible = true;
    window.activeTabIndex = tabIndex + 1;
    window.index = 1;
    app.activate();
    return "focused";
  } catch (error) {
    return "missing";
  }
}

function focusWindow(app, target) {
  const named = collectWindows(snapshot(app)).map((w) => ({ id: w.windowId, name: w.name }));
  const id = pickWindow(target, named);
  if (!id) return "missing";
  try {
    const window = app.windows.byId(Number(id));
    window.visible = true;
    window.index = 1;
    app.activate();
    return "focused";
  } catch (error) {
    return "missing";
  }
}

function close(app, target) {
  try {
    const tab = app.windows
      .byId(Number(target.windowId))
      .tabs.byId(Number(target.tabId));
    if (tab.url() !== target.url) return "missing";
    tab.close();
    return "closed";
  } catch (error) {
    return "missing";
  }
}

function run(argv) {
  const [command, ...rest] = argv;
  if (command === "list") {
    const app = runningApp(rest[0] || "Google Chrome");
    if (!app) return JSON.stringify({ tabs: [], windows: [] });
    const data = snapshot(app);
    return JSON.stringify({ tabs: collectTabs(data), windows: collectWindows(data) });
  }
  if (command === "focus-window") {
    const [windowId, name, appName] = rest;
    const app = runningApp(appName || "Google Chrome");
    return JSON.stringify({ status: app ? focusWindow(app, { windowId, name }) : "missing" });
  }
  if (command === "focus" || command === "close") {
    const [windowId, tabId, url, name] = rest;
    const app = runningApp(name || "Google Chrome");
    if (!app) return JSON.stringify({ status: "missing" });
    const target = { windowId, tabId, url };
    return JSON.stringify({
      status: command === "focus" ? focus(app, target) : close(app, target),
    });
  }
  throw new Error(
    "Usage: chrome-tabs.js list [app] | focus|close <windowId> <tabId> <url> [app] | focus-window <windowId> <name> [app]",
  );
}

if (typeof module !== "undefined")
  module.exports = { collectTabs, collectWindows, pickFocusTarget, pickWindow };