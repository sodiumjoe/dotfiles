export type Tab = {
  windowId: string;
  tabId: string;
  title: string;
  url: string;
};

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

export function parseTabs(json: string): Tab[] {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    throw new Error(FORMAT_ERROR);
  }
  if (!Array.isArray(data)) throw new Error(FORMAT_ERROR);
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