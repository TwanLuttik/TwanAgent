import { Fragment, useEffect, useState, type MouseEvent as ReactMouseEvent } from "react";
import { ChromeTab, ChromeTabGroup, ChromeTabStrip } from "../../components/ChromeTabs";
import { AnchoredMenu, MenuItem } from "../../components/ContextMenu";
import { FileIcon } from "../../components/FileIcon";
import { Symbol } from "../../components/Symbol";
import { TabIcon } from "../../components/TabIcon";
import { browserTabLabel, newBrowserTab, type BrowserState } from "../../lib/browser";
import { reloadPage } from "../../lib/browser-pages";
import { closeAllTabs, closeOtherTabs, updateBrowser, useBrowserPrefs } from "../../lib/browser-store";
import { openUrl } from "../../lib/tauri";
import { pullTabLabel, type PullTabsState } from "../../lib/pull-tabs";
import { editorTabTitle, type EditorState } from "../../lib/editor";
import { conversationTabLabel } from "../../lib/project-tabs";
import { type TabItem, type TabMenu } from "../../lib/split-pane";
import { chatHasRunningTurn, type RunningTurn } from "../../lib/turn";

export type CenterChat = {
  id: string;
  title: string;
  running?: boolean;
};

/** Every mousedown clears the picks. Keeping the empty list avoids a render each time. */
const noPicks = (current: string[]) => (current.length ? [] : current);

export function CenterTabs({
  editor,
  chats,
  items,
  activeChatId,
  runningTurns,
  dirtyFiles = {},
  pendingClosePath = null,
  menu,
  onChat,
  onCloseChat,
  onFile,
  onCloseFile,
  onMenu,
  onSplit,
  onSplitSelected,
  onUnsplit,
  onCloseMenu,
  browser,
  onBrowser,
  onCloseBrowser,
  pulls,
  onPull,
  onClosePull,
}: {
  editor: EditorState;
  browser: BrowserState;
  onBrowser: (id: string) => void;
  onCloseBrowser: (id: string) => void;
  pulls: PullTabsState;
  onPull: (id: string) => void;
  onClosePull: (id: string) => void;
  chats: CenterChat[];
  items: TabItem[];
  activeChatId: string;
  runningTurns?: Readonly<Record<string, RunningTurn>>;
  dirtyFiles?: Readonly<Record<string, boolean>>;
  /** File that needs a second close click because it still has unsaved edits. */
  pendingClosePath?: string | null;
  menu: TabMenu | null;
  onChat: (id: string) => void;
  onCloseChat: (id: string) => void;
  onFile: (path: string) => void;
  onCloseFile: (path: string) => void;
  onMenu: (menu: TabMenu) => void;
  onSplit: (id: string) => void;
  onSplitSelected: (ids: string[]) => void;
  onUnsplit: (groupId: string) => void;
  onCloseMenu: () => void;
}) {
  const browserOn = browser.focused;
  const pullOn = pulls.focused;
  // A browser beside the chat leaves the chat's tab selected too.
  const browserCovers = useBrowserPrefs().layout !== "side" && browserOn;
  const chatOn = !browserCovers && !pullOn && editor.focus !== "file";
  const byId = new Map(chats.map((chat) => [chat.id, chat]));
  const [picked, setPicked] = useState<string[]>([]);
  const [pageMenu, setPageMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const menuPage = pageMenu ? browser.tabs.find((tab) => tab.id === pageMenu.id) : undefined;
  useEffect(() => {
    if (!pageMenu) return;
    const close = () => setPageMenu(null);
    const onKey = (ev: KeyboardEvent) => ev.key === "Escape" && close();
    document.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [pageMenu]);
  const pageAction = (run: () => void) => () => {
    setPageMenu(null);
    run();
  };

  useEffect(() => {
    function onKey(ev: KeyboardEvent) {
      if (ev.key !== "Escape") return;
      setPicked(noPicks);
    }
    function onPointer(ev: MouseEvent) {
      const target = ev.target;
      if (!(target instanceof Element)) {
        setPicked(noPicks);
        return;
      }
      const onTab = Boolean(target.closest(".chrome-tab"));
      if (ev.button === 2 && onTab) return;
      if (onTab && (ev.metaKey || ev.ctrlKey)) return;
      setPicked(noPicks);
    }
    window.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onPointer, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onPointer, true);
    };
  }, []);

  function togglePick(id: string) {
    setPicked((current) => (current.includes(id) ? current.filter((row) => row !== id) : [...current, id]));
  }

  function openChat(id: string) {
    setPicked(noPicks);
    onChat(id);
  }

  const activeKey = pullOn
    ? `pull:${pulls.activeId}`
    : browserOn
      ? `browser:${browser.activeId}`
      : chatOn
        ? activeChatId && `chat:${activeChatId}`
        : `file:${editor.activePath}`;
  const layout = [
    ...items.map((item) =>
      item.kind === "code"
        ? editor.tabs.map((tab) => tab.path).join("\n")
        : item.kind === "split"
          ? item.group.chatIds.join("+")
          : item.id,
    ),
    ...browser.tabs.map((tab) => tab.id),
    ...pulls.tabs.map((tab) => tab.id),
  ].join("\n");

  return (
    <ChromeTabStrip activeKey={activeKey} layout={layout}>
      {items.map((item) => {
        if (item.kind === "code") {
          if (editor.tabs.length === 0) return null;
          return (
            <Fragment key="code">
              {editor.tabs.map((tab) => (
                <FileChromeTab
                  key={tab.path}
                  path={tab.path}
                  selected={!pullOn && !browserCovers && editor.focus === "file" && tab.path === editor.activePath}
                  dirty={Boolean(dirtyFiles[tab.path])}
                  warnClose={Boolean(dirtyFiles[tab.path]) && pendingClosePath === tab.path}
                  onFile={onFile}
                  onClose={onCloseFile}
                />
              ))}
            </Fragment>
          );
        }
        if (item.kind === "split") {
          const [leftId, rightId] = item.group.chatIds;
          const groupOn = chatOn && (leftId === activeChatId || rightId === activeChatId);
          return (
            <ChromeTabGroup key={item.group.id} selected={groupOn}>
              <ChatChromeTab
                id={leftId}
                chat={byId.get(leftId)}
                selected={groupOn && leftId === activeChatId}
                running={Boolean(byId.get(leftId)?.running) || chatHasRunningTurn(runningTurns, leftId)}
                grouped
                onClick={() => openChat(leftId)}
                onClose={() => onCloseChat(leftId)}
                onMenu={(event) =>
                  onMenu({ kind: "split", groupId: item.group.id, pane: 0, x: event.clientX, y: event.clientY })
                }
              />
              <ChatChromeTab
                id={rightId}
                chat={byId.get(rightId)}
                selected={groupOn && rightId === activeChatId}
                running={Boolean(byId.get(rightId)?.running) || chatHasRunningTurn(runningTurns, rightId)}
                grouped
                onClick={() => openChat(rightId)}
                onClose={() => onCloseChat(rightId)}
                onMenu={(event) =>
                  onMenu({ kind: "split", groupId: item.group.id, pane: 1, x: event.clientX, y: event.clientY })
                }
              />
            </ChromeTabGroup>
          );
        }
        const id = item.id;
        return (
          <ChatChromeTab
            key={id}
            id={id}
            chat={byId.get(id)}
            selected={chatOn && id === activeChatId}
            marked={picked.includes(id)}
            running={Boolean(byId.get(id)?.running) || chatHasRunningTurn(runningTurns, id)}
            onClick={(event) => {
              if (event.metaKey || event.ctrlKey) {
                togglePick(id);
                return;
              }
              openChat(id);
            }}
            onClose={() => onCloseChat(id)}
            onMenu={(event) => onMenu({ kind: "chat", id, x: event.clientX, y: event.clientY })}
          />
        );
      })}
      {browser.tabs.map((tab) => (
        <ChromeTab
          key={tab.id}
          tabKey={`browser:${tab.id}`}
          selected={!pullOn && browserOn && tab.id === browser.activeId}
          label={browserTabLabel(tab)}
          tip={tab.url || undefined}
          icon={<TabIcon name="globe" />}
          onClick={() => onBrowser(tab.id)}
          onClose={() => onCloseBrowser(tab.id)}
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setPageMenu({ id: tab.id, x: event.clientX, y: event.clientY });
          }}
        />
      ))}
      {pageMenu && menuPage ? (
        <AnchoredMenu x={pageMenu.x} y={pageMenu.y} label="Browser tab">
          {menuPage.url ? (
            <>
              <MenuItem onClick={pageAction(() => reloadPage(menuPage.id))}>Reload</MenuItem>
              <MenuItem
                onClick={pageAction(() => {
                  const next = newBrowserTab(browser, menuPage.url, undefined, menuPage.id);
                  updateBrowser(() => ({ ...next, focused: browser.focused }));
                  onBrowser(next.activeId ?? menuPage.id);
                })}
              >
                Duplicate
              </MenuItem>
              <MenuItem onClick={pageAction(() => void navigator.clipboard.writeText(menuPage.url).catch(() => undefined))}>Copy link</MenuItem>
              <MenuItem onClick={pageAction(() => void openUrl(menuPage.url).catch(() => undefined))}>Open in default browser</MenuItem>
            </>
          ) : null}
          <MenuItem onClick={pageAction(() => onCloseBrowser(menuPage.id))}>Close</MenuItem>
          {browser.tabs.length > 1 ? (
            <>
              <MenuItem onClick={pageAction(() => closeOtherTabs(menuPage.id))}>Close other pages</MenuItem>
              <MenuItem onClick={pageAction(closeAllTabs)}>Close all pages</MenuItem>
            </>
          ) : null}
        </AnchoredMenu>
      ) : null}
      {pulls.tabs.map((tab) => (
        <ChromeTab
          key={tab.id}
          tabKey={`pull:${tab.id}`}
          selected={pullOn && tab.id === pulls.activeId}
          label={pullTabLabel(tab)}
          tip={`${tab.owner}/${tab.repo} #${tab.number}`}
          icon={<TabIcon name="pull" />}
          onClick={() => onPull(tab.id)}
          onClose={() => onClosePull(tab.id)}
        />
      ))}
      {menu ? (
        <ChatTabMenu
          menu={menu}
          canSplit={menu.kind === "chat" && (picked.includes(menu.id) ? picked.length > 1 : chats.length > 1)}
          onSplit={() => {
            if (menu.kind !== "chat") return;
            const ids = picked.includes(menu.id) ? picked : [menu.id];
            if (ids.length > 1) onSplitSelected(ids);
            else onSplit(menu.id);
            setPicked(noPicks);
            onCloseMenu();
          }}
          onUnsplit={() => {
            if (menu.kind === "split") onUnsplit(menu.groupId);
            onCloseMenu();
          }}
          onCloseTab={() => {
            if (menu.kind === "chat") onCloseChat(menu.id);
            else onCloseChat(splitPaneChatId(items, menu.groupId, menu.pane));
            onCloseMenu();
          }}
          onCloseMenu={onCloseMenu}
          copyId={menu.kind === "chat" ? menu.id : splitPaneChatId(items, menu.groupId, menu.pane)}
        />
      ) : null}
    </ChromeTabStrip>
  );
}

function ChatChromeTab({
  id,
  chat,
  selected,
  marked = false,
  running,
  grouped = false,
  onClick,
  onClose,
  onMenu,
}: {
  id: string;
  chat: CenterChat | undefined;
  selected: boolean;
  marked?: boolean;
  running: boolean;
  grouped?: boolean;
  onClick: (event: ReactMouseEvent<HTMLElement>) => void;
  onClose: () => void;
  onMenu: (event: ReactMouseEvent<HTMLElement>) => void;
}) {
  return (
    <ChromeTab
      tabKey={`chat:${id}`}
      selected={selected}
      label={conversationTabLabel(chat?.title)}
      icon={<TabIcon name="chat" />}
      running={running}
      grouped={grouped}
      marked={marked}
      onClick={onClick}
      onClose={onClose}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onMenu(event);
      }}
    />
  );
}

function FileChromeTab({
  path,
  selected,
  dirty,
  warnClose,
  onFile,
  onClose,
}: {
  path: string;
  selected: boolean;
  dirty: boolean;
  warnClose: boolean;
  onFile: (path: string) => void;
  onClose: (path: string) => void;
}) {
  const label = editorTabTitle(path);
  const warn = "Unsaved changes — click close again to discard";
  return (
    <ChromeTab
      tabKey={`file:${path}`}
      selected={selected}
      label={label}
      tip={warnClose ? warn : path}
      closeTip={warnClose ? warn : undefined}
      icon={<FileIcon name={path} className="size-3.5 shrink-0" />}
      accessory={
        dirty ? <span className="size-1.5 shrink-0 rounded-full bg-accent" aria-label="Unsaved" /> : undefined
      }
      onClick={() => onFile(path)}
      onClose={() => onClose(path)}
    />
  );
}

function splitPaneChatId(items: TabItem[], groupId: string, pane: 0 | 1): string {
  for (const item of items) {
    if (item.kind === "split" && item.group.id === groupId) return item.group.chatIds[pane];
  }
  return "";
}

function ChatTabMenu({
  menu,
  canSplit,
  copyId,
  onSplit,
  onUnsplit,
  onCloseTab,
  onCloseMenu,
}: {
  menu: TabMenu;
  canSplit: boolean;
  copyId: string;
  onSplit: () => void;
  onUnsplit: () => void;
  onCloseTab: () => void;
  onCloseMenu: () => void;
}) {
  return (
    <AnchoredMenu x={menu.x} y={menu.y} label="Conversation tab">
      {menu.kind === "chat" ? (
        <MenuItem disabled={!canSplit} onClick={onSplit}>
          <Symbol name="rectangle.split.2x1" className="size-3.5 text-muted" />
          Split pane
        </MenuItem>
      ) : (
        <MenuItem onClick={onUnsplit}>
          <Symbol name="rectangle.split.2x1" className="size-3.5 text-muted" />
          Unsplit
        </MenuItem>
      )}
      {copyId ? (
        <MenuItem
          onClick={() => {
            void navigator.clipboard.writeText(copyId).catch(() => undefined);
            onCloseMenu();
          }}
        >
          Copy ID
        </MenuItem>
      ) : null}
      <MenuItem onClick={onCloseTab}>Close</MenuItem>
    </AnchoredMenu>
  );
}
