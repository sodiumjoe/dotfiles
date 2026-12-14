export type LauncherCommand = { title: string; deeplink: string; keywords: string[] };

export function parseCommands(raw: unknown): { commands: LauncherCommand[]; errors: string[] } {
  if (!Array.isArray(raw)) return { commands: [], errors: ["commands.json must be an array"] };
  const commands: LauncherCommand[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  raw.forEach((entry: unknown, index) => {
    const label = `Entry ${index + 1}`;
    const e = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
    if (typeof e.title !== "string" || e.title.trim() === "") {
      errors.push(`${label}: title must be a non-empty string`);
      return;
    }
    if (typeof e.deeplink !== "string" || !e.deeplink.startsWith("raycast://")) {
      errors.push(`${label}: deeplink must start with "raycast://"`);
      return;
    }
    const keywords = e.keywords ?? [];
    if (!Array.isArray(keywords) || !keywords.every((k) => typeof k === "string")) {
      errors.push(`${label}: keywords must be a list of strings`);
      return;
    }
    if (seen.has(e.deeplink)) {
      errors.push(`${label}: duplicate deeplink`);
      return;
    }
    seen.add(e.deeplink);
    commands.push({ title: e.title, deeplink: e.deeplink, keywords });
  });
  return { commands, errors };
}