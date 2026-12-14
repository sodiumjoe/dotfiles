export type Tab = {
  windowId: string;
  tabId: string;
  title: string;
  url: string;
};

export type ChromeWindow = { windowId: string; name: string; tabCount: number };

const FORMAT_ERROR = "Chrome returned tabs in an unexpected format";

export function stripScheme(url: string): string {
  return url.replace(/(^\w+:|^)\/\//, "");
}

function isTabShape(value: unknown): value is Tab {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.windowId === "string" &&
    typeof v.tabId === "string" &&
    typeof v.title === "string" &&
    typeof v.url === "string"
  );
}

function isWindowShape(value: unknown): value is ChromeWindow {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.windowId === "string" && typeof v.name === "string" && v.name !== "" && typeof v.tabCount === "number";
}

function parseTabList(data: unknown[]): Tab[] {
  const seen = new Set<string>();
  const tabs: Tab[] = [];
  for (const entry of data) {
    if (!isTabShape(entry) || seen.has(entry.url)) continue;
    seen.add(entry.url);
    tabs.push({
      windowId: entry.windowId,
      tabId: entry.tabId,
      title: entry.title || stripScheme(entry.url),
      url: entry.url,
    });
  }
  return tabs;
}

export function parseChrome(json: string): { tabs: Tab[]; windows: ChromeWindow[] } {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    throw new Error(FORMAT_ERROR);
  }
  const d = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
  if (Array.isArray(data) || !Array.isArray(d.tabs) || !Array.isArray(d.windows)) throw new Error(FORMAT_ERROR);
  return {
    tabs: parseTabList(d.tabs),
    windows: d.windows
      .filter(isWindowShape)
      .map((w) => ({ windowId: w.windowId, name: w.name, tabCount: w.tabCount })),
  };
}

export function tabDomain(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

export function tabKeywords(url: string): string[] {
  const stripped = stripScheme(url);
  let text: string;
  try {
    text = decodeURIComponent(stripped);
  } catch {
    text = stripped;
  }
  const words = text.split(/[^\w]+/).filter((word) => word.length >= 2);
  return [...new Set(words)];
}