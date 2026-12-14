import {
  Action,
  ActionPanel,
  closeMainWindow,
  getApplications,
  Icon,
  List,
  open,
  showToast,
  Toast,
  type Image,
} from "@raycast/api";
import {
  showFailureToast,
  useCachedPromise,
  useFrecencySorting,
} from "@raycast/utils";
import { useEffect, useMemo } from "react";
import rawCommands from "../commands.json";
import { closeTab, focusTab, focusWindow, listChrome } from "./chrome";
import { parseCommands } from "./commands";
import { buildItems, groupSections, type LauncherItem } from "./items";

const CHROME = "Google Chrome";
const CHROME_ICON: Image.ImageLike = {
  fileIcon: "/Applications/Google Chrome.app",
};
const { commands, errors: commandErrors } = parseCommands(rawCommands);

function icon(item: LauncherItem): Image.ImageLike {
  if (item.kind === "app") return { fileIcon: item.app.path };
  if (item.kind === "tab") return CHROME_ICON;
  if (item.kind === "window") return Icon.AppWindow;
  return Icon.Terminal;
}

async function attempt(title: string, action: () => Promise<void>) {
  try {
    await action();
  } catch (error) {
    await showFailureToast(error, { title });
  }
}

export default function Command() {
  const { data: apps, isLoading: appsLoading } =
    useCachedPromise(getApplications);
  const {
    data: chrome,
    isLoading: tabsLoading,
    revalidate: revalidateTabs,
  } = useCachedPromise(listChrome, [], {
    keepPreviousData: true,
    onError: (error) => {
      showFailureToast(error, { title: "Couldn't read Chrome tabs" });
    },
  });

  useEffect(() => {
    if (commandErrors.length > 0) {
      showToast({
        style: Toast.Style.Failure,
        title: "commands.json has problems",
        message: commandErrors.join("\n"),
      });
    }
  }, []);

  const items = useMemo(
    () =>
      buildItems({
        apps: apps ?? [],
        tabs: chrome?.tabs ?? [],
        windows: chrome?.windows ?? [],
        commands,
      }),
    [apps, chrome],
  );
  const { data: ranked, visitItem } = useFrecencySorting(items, {
    key: (item) => item.id,
  });

  function actions(item: LauncherItem) {
    if (item.kind === "window") {
      return (
        <ActionPanel>
          <Action
            title="Switch to Window"
            icon={Icon.AppWindow}
            onAction={() =>
              attempt(`Couldn't switch to ${item.window.name}`, async () => {
                if ((await focusWindow(item.window)) === "missing") {
                  await showToast({
                    style: Toast.Style.Failure,
                    title: `${item.window.name} is no longer open`,
                  });
                  revalidateTabs();
                  return;
                }
                await visitItem(item);
                await closeMainWindow();
              })
            }
          />
        </ActionPanel>
      );
    }
    if (item.kind === "app") {
      return (
        <ActionPanel>
          <Action
            title="Open"
            icon={Icon.AppWindow}
            onAction={() =>
              attempt(`Couldn't open ${item.app.name}`, async () => {
                await visitItem(item);
                await open(item.app.path);
                await closeMainWindow();
              })
            }
          />
        </ActionPanel>
      );
    }
    if (item.kind === "tab") {
      const { tab } = item;
      return (
        <ActionPanel>
          <Action
            title="Switch to Tab"
            icon={Icon.ArrowRight}
            onAction={() =>
              attempt("Couldn't switch to the tab", async () => {
                await visitItem(item);
                if ((await focusTab(tab)) === "missing")
                  await open(tab.url, CHROME);
                await closeMainWindow();
              })
            }
          />
          <Action.CopyToClipboard
            title="Copy URL"
            content={tab.url}
            shortcut={{ modifiers: ["cmd", "shift"], key: "c" }}
            onCopy={() => visitItem(item)}
          />
          <Action.CopyToClipboard
            title="Copy as Markdown Link"
            content={`[${tab.title}](${tab.url})`}
            shortcut={{ modifiers: ["cmd", "shift"], key: "l" }}
            onCopy={() => visitItem(item)}
          />
          <Action
            title="Close Tab"
            icon={Icon.XMarkCircle}
            style={Action.Style.Destructive}
            shortcut={{ modifiers: ["ctrl"], key: "x" }}
            onAction={() =>
              attempt("Couldn't close the tab", async () => {
                try {
                  if ((await closeTab(tab)) === "missing") {
                    await showToast({
                      style: Toast.Style.Failure,
                      title: "Tab has changed since the list loaded",
                    });
                  }
                } finally {
                  revalidateTabs();
                }
              })
            }
          />
        </ActionPanel>
      );
    }
    return (
      <ActionPanel>
        <Action
          title="Run Command"
          icon={Icon.Play}
          onAction={() =>
            attempt(`Couldn't run ${item.command.title}`, async () => {
              await visitItem(item);
              await open(item.command.deeplink);
            })
          }
        />
      </ActionPanel>
    );
  }

  return (
    <List
      isLoading={appsLoading || tabsLoading}
      searchBarPlaceholder="Search apps, Chrome tabs and commands"
    >
      {groupSections(ranked).map((section) => (
        <List.Section key={section.title} title={section.title}>
          {section.items.map((item) => (
            <List.Item
              key={item.id}
              id={item.id}
              title={item.title}
              subtitle={item.subtitle}
              keywords={item.keywords}
              icon={icon(item)}
              actions={actions(item)}
            />
          ))}
        </List.Section>
      ))}
    </List>
  );
}