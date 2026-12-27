import { Fragment, useEffect, useState, type MouseEvent as ReactMouseEvent } from "react";
import { ChromeTab, ChromeTabGroup, ChromeTabStrip } from "../../components/ChromeTabs";
import { AnchoredMenu, MenuItem } from "../../components/ContextMenu";
import { FileIcon } from "../../components/FileIcon";
import { Symbol } from "../../components/Symbol";
import { isMacOS } from "../../components/WindowButtons";
import { browserTabLabel, type BrowserState } from "../../lib/browser";
import { pullTabLabel, type PullTabsState } from "../../lib/pull-tabs";
import { editorTabTitle, type EditorState } from "../../lib/editor";
import { conversationTabLabel } from "../../lib/project-tabs";
import { type TabItem, type TabMenu } from "../../lib/split-pane";
import { chatHasRunningTurn, type RunningTurn } from "../../lib/turn";

export function NewChatMenu({
  disabled,
  onNew,
  onCaptain,
}: {
  disabled: boolean;
  onNew: () => void;
  onCaptain?: () => void;
}) {
  return (
    <div className="flex items-center gap-2.5">
      <button
        type="button"
        disabled={disabled}
        onClick={onNew}
        title={isMacOS() ? "New chat ⌘N" : "New chat Ctrl+N"}
        className="text-[11px] font-medium text-ink disabled:opacity-35"
      >
        New chat
      </button>
      {onCaptain ? (
        <button
          type="button"
          disabled={disabled}
          onClick={onCaptain}
          className="text-[11px] font-medium text-ink disabled:opacity-35"
        >
          Captain
        </button>
      ) : null}
    </div>
  );
}

export type CenterChat = {
  id: string;
  title: string;
  running?: boolean;
};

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
  settings = null,
  onCloseSettings,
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
  /** The open settings page. It takes the tab strip while settings fills the canvas. */
  settings?: { label: string; icon: string } | null;
  onCloseSettings?: () => void;
}) {
  const browserOn = browser.focused;
  const pullOn = pulls.focused;
  const chatOn = !browserOn && !pullOn && editor.focus !== "file";
  const byId = new Map(chats.map((chat) => [chat.id, chat]));
  const [picked, setPicked] = useState<string[]>([]);

  useEffect(() => {
    function onKey(ev: KeyboardEvent) {
      if (ev.key !== "Escape") return;
      setPicked([]);
    }
    function onPointer(ev: MouseEvent) {
      const target = ev.target;
      if (!(target instanceof Element)) {
        setPicked([]);
        return;
      }
      const onTab = Boolean(target.closest(".chrome-tab"));
      if (ev.button === 2 && onTab) return;
      if (onTab && (ev.metaKey || ev.ctrlKey)) return;
      setPicked([]);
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
    setPicked([]);
    onChat(id);
  }

  return (
    <ChromeTabStrip>
      {items.map((item) => {
        if (item.kind === "code") {
          if (editor.tabs.length === 0) return null;
          return (
            <Fragment key="code">
              {editor.tabs.map((tab) => (
                <FileChromeTab
                  key={tab.path}
                  path={tab.path}
                  selected={!settings && !pullOn && !browserOn && editor.focus === "file" && tab.path === editor.activePath}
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
            <ChromeTabGroup key={item.group.id} selected={!settings && groupOn}>
              <ChatChromeTab
                chat={byId.get(leftId)}
                selected={!settings && groupOn && leftId === activeChatId}
                running={Boolean(byId.get(leftId)?.running) || chatHasRunningTurn(runningTurns, leftId)}
                grouped
                onClick={() => openChat(leftId)}
                onClose={() => onCloseChat(leftId)}
                onMenu={(event) =>
                  onMenu({ kind: "split", groupId: item.group.id, pane: 0, x: event.clientX, y: event.clientY })
                }
              />
              <ChatChromeTab
                chat={byId.get(rightId)}
                selected={!settings && groupOn && rightId === activeChatId}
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
            chat={byId.get(id)}
            selected={!settings && chatOn && id === activeChatId}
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
          selected={!settings && !pullOn && browserOn && tab.id === browser.activeId}
          label={browserTabLabel(tab)}
          tip={tab.url}
          icon={<Symbol name="globe" className="size-3.5 shrink-0" />}
          onClick={() => onBrowser(tab.id)}
          onClose={() => onCloseBrowser(tab.id)}
        />
      ))}
      {pulls.tabs.map((tab) => (
        <ChromeTab
          key={tab.id}
          selected={!settings && pullOn && tab.id === pulls.activeId}
          label={pullTabLabel(tab)}
          tip={`${tab.owner}/${tab.repo} #${tab.number}`}
          icon={<Symbol name="arrow.triangle.branch" className="size-3.5 shrink-0" />}
          onClick={() => onPull(tab.id)}
          onClose={() => onClosePull(tab.id)}
        />
      ))}
      {settings ? (
        <ChromeTab
          selected
          label={settings.label}
          icon={<Symbol name={settings.icon} className="size-3.5 shrink-0" />}
          onClick={() => undefined}
          onClose={onCloseSettings}
        />
      ) : null}
      {menu ? (
        <ChatTabMenu
          menu={menu}
          canSplit={menu.kind === "chat" && (picked.includes(menu.id) ? picked.length > 1 : chats.length > 1)}
          onSplit={() => {
            if (menu.kind !== "chat") return;
            const ids = picked.includes(menu.id) ? picked : [menu.id];
            if (ids.length > 1) onSplitSelected(ids);
            else onSplit(menu.id);
            setPicked([]);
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
  chat,
  selected,
  marked = false,
  running,
  grouped = false,
  onClick,
  onClose,
  onMenu,
}: {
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
      selected={selected}
      label={conversationTabLabel(chat?.title)}
      icon={<Symbol name="bubble.dots" className="size-3.5 shrink-0" />}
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
