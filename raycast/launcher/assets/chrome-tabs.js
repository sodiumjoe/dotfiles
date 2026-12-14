#!/usr/bin/osascript -l JavaScript

function runningApp(name) {
  try {
    const app = Application(name);
    return app.running() ? app : null;
  } catch (error) {
    return null;
  }
}

function listTabs(name) {
  const app = runningApp(name);
  if (!app) return [];
  const windowIds = app.windows.id();
  const tabIds = app.windows.tabs.id();
  const titles = app.windows.tabs.title();
  const urls = app.windows.tabs.url();
  const tabs = [];
  if (
    tabIds.length !== windowIds.length ||
    titles.length !== windowIds.length ||
    urls.length !== windowIds.length
  ) {
    return tabs;
  }
  for (let w = 0; w < windowIds.length; w++) {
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

function findTab(name, windowId, tabId, url) {
  const app = runningApp(name);
  if (!app) return null;
  const windowIndex = app.windows.id().map(String).indexOf(windowId);
  if (windowIndex < 0) return null;
  const window = app.windows[windowIndex];
  const tabIndex = window.tabs.id().map(String).indexOf(tabId);
  if (tabIndex < 0) return null;
  if (window.tabs[tabIndex].url() !== url) return null;
  return { app, window, tabIndex };
}

function run(argv) {
  const [command, ...rest] = argv;
  if (command === "list") {
    return JSON.stringify(listTabs(rest[0] || "Google Chrome"));
  }
  if (command === "focus" || command === "close") {
    const [windowId, tabId, url, name] = rest;
    const found = findTab(name || "Google Chrome", windowId, tabId, url);
    if (!found) return JSON.stringify({ status: "missing" });
    if (command === "close") {
      found.window.tabs[found.tabIndex].close();
      return JSON.stringify({ status: "closed" });
    }
    found.window.visible = true;
    found.window.activeTabIndex = found.tabIndex + 1;
    found.window.index = 1;
    found.app.activate();
    return JSON.stringify({ status: "focused" });
  }
  throw new Error(
    "Usage: chrome-tabs.js list [app] | focus|close <windowId> <tabId> <url> [app]",
  );
}