import { useState } from "react";
import { ThemePicker } from "../../components/ThemePicker";
import {
  loadDitherBackground,
  loadExpandEdits,
  loadExpandToolCalls,
  loadFileHoverCard,
  loadLiveSocketDebug,
  loadMarkdownOpenMode,
  loadPerfOverlay,
  loadScreenshotSize,
  clampSidebarRecentDays,
  loadSidebarAccountUsage,
  loadSidebarRecentDays,
  loadWrapLines,
  saveMarkdownOpenMode,
  saveSidebarAccountUsage,
  saveSidebarRecentDays,
  setDitherBackground,
  setExpandEdits,
  setExpandToolCalls,
  setFileHoverCard,
  setLiveSocketDebug,
  setPerfOverlay,
  setScreenshotSize,
  setWrapLines,
  type MarkdownOpenMode,
  type ScreenshotSize,
  type SidebarAccountUsageMode,
} from "../../lib/prefs";
import { loadTheme, type ThemeSelection } from "../../lib/theme";
import { Block, Choice, flatFieldClass, Group, Page, Row, Toggle } from "./SettingsChrome";

export function AppearancePane() {
  const [theme, setThemeSel] = useState<ThemeSelection>(() => loadTheme());
  const [dither, setDitherOn] = useState(() => loadDitherBackground());
  const [expandToolCalls, setExpandToolCallsOn] = useState(() => loadExpandToolCalls());
  const [fileHoverCard, setFileHoverCardOn] = useState(() => loadFileHoverCard());
  const [perfOverlay, setPerfOverlayOn] = useState(() => loadPerfOverlay());
  const [liveSocketDebug, setLiveSocketDebugOn] = useState(() => loadLiveSocketDebug());
  const [expandEdits, setExpandEditsOn] = useState(() => loadExpandEdits());
  const [wrapLines, setWrapLinesOn] = useState(() => loadWrapLines());
  const [markdownOpen, setMarkdownOpen] = useState<MarkdownOpenMode>(() => loadMarkdownOpenMode());
  const [accountUsage, setAccountUsage] = useState<SidebarAccountUsageMode>(() => loadSidebarAccountUsage());
  const [recentDays, setRecentDays] = useState(() => String(loadSidebarRecentDays()));
  const [screenshotSize, setScreenshotSizeOn] = useState<ScreenshotSize>(() => loadScreenshotSize());

  return (
    <Page title="Appearance" text="Theme, the sidebar, and how chats and files open.">
      <Group title="Theme">
        <Block>
          <ThemePicker value={theme} onChange={setThemeSel} />
        </Block>
      </Group>

      <Group title="Sidebar" text="How far back the chat list goes, and what sits under it.">
        <Row title="Recent chats" text="Show chats from the last few days, plus any that are open or still running. Search still finds older ones.">
          <label className="flex shrink-0 items-center gap-2 text-[12px] text-muted">
            <input
              type="number"
              min={1}
              max={365}
              inputMode="numeric"
              aria-label="Recent chats, in days"
              value={recentDays}
              onChange={(event) => setRecentDays(event.target.value)}
              onBlur={() => {
                const next = clampSidebarRecentDays(Number(recentDays));
                setRecentDays(String(next));
                saveSidebarRecentDays(next);
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                event.currentTarget.blur();
              }}
              className={`${flatFieldClass} w-14 [appearance:textfield] text-center tabular-nums [&::-webkit-inner-spin-button]:appearance-none`}
            />
            days
          </label>
        </Row>
        <Choice
          title="Account usage"
          text="Plans and rate limits under Usage. Minimized is one line per account."
          value={accountUsage}
          options={[
            { id: "full", label: "Full" },
            { id: "minimized", label: "Minimized" },
            { id: "off", label: "Off" },
          ] as const}
          onChange={(next) => {
            setAccountUsage(next);
            saveSidebarAccountUsage(next);
          }}
        />
      </Group>

      <Group title="Chat">
        <Toggle
          title="Dithered background"
          text="Slowly moving dithered gradient behind a new chat."
          checked={dither}
          onChange={(next) => {
            setDitherOn(next);
            setDitherBackground(next);
          }}
        />
        <Choice
          title="Screenshots"
          text="How big a page shot is in the chat. Click one to open it full size."
          value={screenshotSize}
          options={[
            { id: "small", label: "Small" },
            { id: "medium", label: "Medium" },
            { id: "large", label: "Large" },
          ] as const}
          onChange={(next) => {
            setScreenshotSizeOn(next);
            setScreenshotSize(next);
          }}
        />
        <Toggle
          title="File hover cards"
          text="Show a small preview when you hover a file name."
          checked={fileHoverCard}
          onChange={(next) => {
            setFileHoverCardOn(next);
            setFileHoverCard(next);
          }}
        />
        <Toggle
          title="Keep tool calls expanded"
          text="List every tool call in full instead of folding them into a short summary."
          checked={expandToolCalls}
          onChange={(next) => {
            setExpandToolCallsOn(next);
            setExpandToolCalls(next);
          }}
        />
        <Toggle
          title="Expand edits"
          text="Open file edit diffs. Reads, lists, and commands stay collapsed."
          checked={expandEdits}
          onChange={(next) => {
            setExpandEditsOn(next);
            setExpandEdits(next);
          }}
        />
        <Choice
          title="Open Markdown in"
          text="You can still switch on the file tab."
          value={markdownOpen}
          options={[
            { id: "editor", label: "Editor" },
            { id: "viewer", label: "Viewer" },
          ] as const}
          onChange={(next) => {
            setMarkdownOpen(next);
            saveMarkdownOpenMode(next);
          }}
        />
      </Group>

      <Group title="Editor">
        <Toggle
          title="Wrap lines"
          text="Break long lines so you don't have to scroll sideways."
          checked={wrapLines}
          onChange={(next) => {
            setWrapLinesOn(next);
            setWrapLines(next);
          }}
        />
      </Group>

      <Group title="Developer" text="Overlays for checking the app. Off unless you are debugging.">
        <Toggle
          title="Performance overlay"
          text="FPS, native CPU, and memory in the bottom-right."
          checked={perfOverlay}
          onChange={(next) => {
            setPerfOverlayOn(next);
            setPerfOverlay(next);
          }}
        />
        <Toggle
          title="Live socket debug"
          text="Raw websocket frames from a cloud conversation."
          checked={liveSocketDebug}
          onChange={(next) => {
            setLiveSocketDebugOn(next);
            setLiveSocketDebug(next);
          }}
        />
      </Group>
    </Page>
  );
}
