# Launcher

A local Raycast extension with one command, Launcher. It searches named Google Chrome windows, open Chrome tabs, installed applications, and the Raycast commands listed in `commands.json` from one search bar with no prefix. It's meant to replace Alfred on Cmd+Space.

The list has four sections, in this order: Chrome Windows, Chrome Tabs, Applications and Commands. Chrome Windows lists only windows you have named with Chrome's Name Window… command, with each window's tab count. Frequently and recently used items rank higher within each section. Chrome tabs are read through AppleScript, so the Raycast browser extension isn't needed. The last tab list shows immediately while a fresh one loads.

## Actions

| Item | Enter | Other actions (Cmd+K) |
|---|---|---|
| Chrome window | Bring it to the front, with the tab it had active. If the window's ID changed, for example after a Chrome restart, find it by name. | |
| Application | Open it | |
| Chrome tab | Switch to it. If the listed tab has closed, switch to another tab with the same URL, or to the same tab if it has moved to another page on the same site. Otherwise open the URL. | Copy URL (Cmd+Shift+C), Copy as Markdown Link (Cmd+Shift+L), Close Tab (Ctrl+X) |
| Command | Run it through its deeplink | |

Close Tab only closes the tab if its URL still matches the listed one, so it doesn't close a tab that has changed since the list loaded. Incognito windows are left out of the list, so their tabs never reach Raycast's cache or ranking data.

## Setup

1. Run `npm ci` in this directory.
2. Run `npm run dev` once to register the extension with Raycast, or use Raycast's Import Extension command on this directory.
3. Free Cmd+Space by moving Raycast's own hotkey, Spotlight's shortcut and Alfred's hotkey elsewhere. Then bind Launcher to Cmd+Space in Raycast Settings → Extensions.
4. On first use, allow Raycast to control Google Chrome when macOS asks. If you deny it, apps and commands still list, and a toast explains how to allow it in System Settings → Privacy & Security → Automation.

esbuild's native binary is blocked by Santa, so `package.json` overrides `esbuild` with `esbuild-wasm`. Raycast's build tools bundle with esbuild, and the WebAssembly build works the same way, only more slowly.

## Commands

`commands.json` is a list of entries with a `title`, a `deeplink` and optional `keywords`:

```json
{ "title": "Clipboard History", "deeplink": "raycast://extensions/raycast/clipboard-history/clipboard-history", "keywords": ["clipboard", "paste"] }
```

Get a command's deeplink from the Copy Deeplink action on that command in Raycast's main search. The two seed entries were written by hand and haven't been checked, so replace them that way. The file is bundled at build time, so run `npm run dev` again or re-import the extension after editing it. Invalid entries are skipped, and a toast lists the problems.

## Development

- `npm test` runs the unit tests.
- `npm run typecheck` runs `tsc`.
- `npm run build` builds into `dist/`.

## Manual checks

These need Raycast installed:

- The list appears instantly on the second open, and tabs refresh in place.
- Typing part of a window name, such as `climate`, lists that window first, and Enter brings it to the front.
- Typing a tab title with no prefix finds the tab, and Enter switches to it.
- A tab closed after the list opened falls back to opening its URL.
- A Gmail or Jira tab that changed its own URL after the list was cached is switched to, not opened again.
- Navigating a listed tab to another page and then using Close Tab on it shows the changed-tab toast and closes nothing.
- Copy URL, Copy as Markdown Link and Close Tab each work.
- Seed commands open after replacing their deeplinks. Check whether Raycast's deeplink confirmation appears every time.
- Denying Automation shows the permission toast, and apps still list.