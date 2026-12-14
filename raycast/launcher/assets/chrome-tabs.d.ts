import type { Tab } from "../src/tabs";

export type TabSnapshot = {
  windowIds: string[];
  modes: string[];
  tabIds: string[][];
  titles: string[][];
  urls: string[][];
};

export type TabTarget = { windowId: string; tabId: string; url: string };

export type WindowTabs = { id: string; tabs: { id: string; url: string }[] };

export function collectTabs(snapshot: TabSnapshot): Tab[];

export function pickFocusTarget(target: TabTarget, windows: WindowTabs[]): { windowId: string; tabId: string } | null;