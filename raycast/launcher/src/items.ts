import type { LauncherCommand } from "./commands";
import { tabDomain, tabKeywords, type Tab } from "./tabs";

export type AppInfo = { name: string; path: string; bundleId?: string };

export type SectionTitle = "Applications" | "Chrome Tabs" | "Commands";

export type LauncherItem = {
  id: string;
  section: SectionTitle;
  title: string;
  subtitle?: string;
  keywords: string[];
} & ({ kind: "app"; app: AppInfo } | { kind: "tab"; tab: Tab } | { kind: "command"; command: LauncherCommand });

const SECTION_ORDER: SectionTitle[] = ["Applications", "Chrome Tabs", "Commands"];

export function buildItems(apps: AppInfo[], tabs: Tab[], commands: LauncherCommand[]): LauncherItem[] {
  const all: LauncherItem[] = [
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