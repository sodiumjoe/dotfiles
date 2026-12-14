import type { LauncherCommand } from "./commands";
import { tabDomain, tabKeywords, type ChromeWindow, type Tab } from "./tabs";

export type AppInfo = { name: string; path: string; bundleId?: string };

export type SectionTitle = "Chrome Windows" | "Chrome Tabs" | "Applications" | "Commands";

export type LauncherItem = {
  id: string;
  section: SectionTitle;
  title: string;
  subtitle?: string;
  keywords: string[];
} & (
  | { kind: "window"; window: ChromeWindow }
  | { kind: "app"; app: AppInfo }
  | { kind: "tab"; tab: Tab }
  | { kind: "command"; command: LauncherCommand }
);

const SECTION_ORDER: SectionTitle[] = ["Chrome Windows", "Chrome Tabs", "Applications", "Commands"];

export function buildItems({
  apps,
  tabs,
  commands,
  windows,
}: {
  apps: AppInfo[];
  tabs: Tab[];
  commands: LauncherCommand[];
  windows: ChromeWindow[];
}): LauncherItem[] {
  const all: LauncherItem[] = [
    ...windows.map(
      (window): LauncherItem => ({
        kind: "window",
        window,
        id: `window:${window.name}`,
        section: "Chrome Windows",
        title: window.name,
        subtitle: window.tabCount === 1 ? "1 tab" : `${window.tabCount} tabs`,
        keywords: [],
      }),
    ),
    ...apps.map(
      (app): LauncherItem => ({
        kind: "app",
        app,
        id: `app:${app.bundleId ?? app.path}`,
        section: "Applications",
        title: app.name,
        keywords: app.bundleId ? app.bundleId.split(".").filter(Boolean) : [],
      }),
    ),
    ...tabs.map(
      (tab): LauncherItem => ({
        kind: "tab",
        tab,
        id: `tab:${tab.url}`,
        section: "Chrome Tabs",
        title: tab.title,
        subtitle: tabDomain(tab.url),
        keywords: tabKeywords(tab.url),
      }),
    ),
    ...commands.map(
      (command): LauncherItem => ({
        kind: "command",
        command,
        id: `command:${command.deeplink}`,
        section: "Commands",
        title: command.title,
        keywords: command.keywords,
      }),
    ),
  ];
  const seen = new Set<string>();
  return all.filter((item) => !seen.has(item.id) && seen.add(item.id));
}

export function groupSections(items: LauncherItem[]): { title: SectionTitle; items: LauncherItem[] }[] {
  return SECTION_ORDER.map((title) => ({ title, items: items.filter((item) => item.section === title) })).filter(
    (section) => section.items.length > 0,
  );
}