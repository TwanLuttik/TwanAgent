import { Prec, Transaction, type Extension } from "@codemirror/state";
import { CodeSkeleton, DocumentSkeleton } from "./Skeleton";
import { EditorView, keymap } from "@codemirror/view";
import { langs } from "@uiw/codemirror-extensions-langs";
import CodeMirror, { ExternalChange, type BasicSetupOptions, type ReactCodeMirrorRef } from "@uiw/react-codemirror";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { popoverClass } from "./ui/styles";
import {
  editorTabTitle,
  isAllDiffPath,
  isMcpEditorPath,
  isSkillEditorPath,
  languageForPath,
  mcpSourceFromPath,
  mediaKindForPath,
  skillSourceFromPath,
  type EditorFileView,
  type MarkdownOpenMode,
} from "../lib/editor";

import { userMcpRel } from "../lib/mcp";
import { userSkillRel } from "../lib/skill";
import { addedFileDiff, deletedFileDiff, gutterMarksFromDiff, parseGitDiff, type GutterMark } from "../lib/git-diff";
import { gitChangeGutter } from "../lib/editor-git-gutter";
import { editorLineWrapping, editorTheme } from "../lib/editor-theme";
import {
  bufferIsDirty,
  buffersAfterRefresh,
  buffersWithRead,
  editorText,
  minimalChange,
  sameMarks,
  type EditorBuffer as Buffer,
} from "../lib/editor-buffer";
import { loadWrapLines, subscribePrefs } from "../lib/prefs";
import { normalizeGitPath } from "../lib/core";
import { fileRefreshRevision, subscribeFileRefresh } from "../lib/file-structure";
import { selectionPromptSnippet, selectionRangeFromOffsets } from "../lib/editor-selection";
import * as api from "../lib/tauri";
import { isMacOS } from "./WindowButtons";
import { ChatMarkdown } from "./ChatMarkdown";
import { Media, type MediaMeta } from "./Media";
import { GitDiffView } from "./GitDiffView";
import { Symbol } from "./Symbol";

// CodeMirror reconfigures whenever one of these props changes identity, so all of them stay stable.
const BASIC_SETUP: BasicSetupOptions = {
  lineNumbers: true,
  foldGutter: true,
  highlightActiveLine: true,
  autocompletion: true,
  tabSize: 2,
};

type EditorProps = {
  workspace: string;
  path: string;
  markdownView?: MarkdownOpenMode | null;
  fileView?: EditorFileView;
  onMarkdownView?: (mode: MarkdownOpenMode) => void;
  onDirty?: (path: string, dirty: boolean) => void;
  onSendToChat?: (snippet: string) => void;
};

/** A streaming reply redraws the window many times a second. The open file sits those out. */
export function Editor({ onMarkdownView, onDirty, onSendToChat, ...rest }: EditorProps) {
  const latest = useRef({ onMarkdownView, onDirty, onSendToChat });
  useLayoutEffect(() => {
    latest.current = { onMarkdownView, onDirty, onSendToChat };
  });
  const showMarkdown = useCallback((mode: MarkdownOpenMode) => latest.current.onMarkdownView?.(mode), []);
  const markDirty = useCallback((path: string, dirty: boolean) => latest.current.onDirty?.(path, dirty), []);
  const sendToChat = useCallback((snippet: string) => latest.current.onSendToChat?.(snippet), []);
  return <OpenEditor {...rest} onMarkdownView={showMarkdown} onDirty={markDirty} onSendToChat={sendToChat} />;
}

const OpenEditor = memo(function OpenEditor({
  workspace,
  path,
  markdownView = null,
  fileView = "edit",
  onMarkdownView,
  onDirty,
  onSendToChat,
}: EditorProps) {
  const [buffers, setBuffers] = useState<Record<string, Buffer>>({});
  const [saving, setSaving] = useState(false);
  const [mediaMeta, setMediaMeta] = useState<MediaMeta | null>(null);
  const [gutterMarks, setGutterMarks] = useState<Map<number, GutterMark>>(() => new Map());
  const [selectionTip, setSelectionTip] = useState<{ top: number; left: number; snippet: string } | null>(
    null,
  );
  const tick = useSyncExternalStore(subscribeFileRefresh, fileRefreshRevision, fileRefreshRevision);
  const seenRefresh = useRef(tick);
  const buf = buffers[path];
  const dirty = Boolean(buf && bufferIsDirty(buf) && !buf.error);
  const media = mediaKindForPath(path);
  const mode = useThemeMode();
  const wrapLines = useWrapLines();

  const buffersRef = useRef(buffers);
  buffersRef.current = buffers;
  const editorRef = useRef<ReactCodeMirrorRef>(null);
  const openPath = useRef(path);
  openPath.current = path;
  // Only the newest read of a file may land. Saving also outdates a read still on its way.
  const reads = useRef(new Map<string, object>());

  const load = useCallback(
    async (file: string, force = false) => {
      if (mediaKindForPath(file) || isAllDiffPath(file)) return;
      const existing = buffersRef.current[file];
      if (existing && bufferIsDirty(existing)) return;
      if (existing && !force && !existing.error) return;
      const read = {};
      reads.current.set(file, read);
      const current = () => reads.current.get(file) === read;
      try {
        const text = await readEditorFile(workspace, file);
        if (!current()) return;
        reads.current.delete(file);
        const shown = buffersRef.current[file];
        const view = editorRef.current?.view;
        if (view && shown && file === openPath.current && shown.draft !== text && !bufferIsDirty(shown)) {
          const doc = view.state.doc.toString();
          const before = editorText(shown.draft);
          const after = editorText(text);
          if (doc === before && doc !== after) {
            view.dispatch({
              changes: minimalChange(doc, after),
              annotations: [ExternalChange.of(true), Transaction.addToHistory.of(false)],
            });
          }
        }
        setBuffers((prev) => buffersWithRead(prev, file, { text }));
      } catch (e) {
        if (current()) setBuffers((prev) => buffersWithRead(prev, file, { error: String(e) }));
      } finally {
        if (current()) reads.current.delete(file);
      }
    },
    [workspace],
  );

  const loadedWorkspace = useRef(workspace);
  useEffect(() => {
    if (loadedWorkspace.current !== workspace) {
      loadedWorkspace.current = workspace;
      reads.current.clear();
      buffersRef.current = {};
      setBuffers({});
      setGutterMarks(new Map());
    }
    if (path) void load(path);
  }, [workspace, path, load]);

  useEffect(() => {
    setSelectionTip(null);
  }, [path, fileView, markdownView]);

  useEffect(() => {
    if (!selectionTip) return;
    function onKey(ev: KeyboardEvent) {
      if (ev.key === "Escape") setSelectionTip(null);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectionTip]);

  useEffect(() => {
    if (tick === seenRefresh.current) return;
    seenRefresh.current = tick;
    // Files on disk may have changed, from a running chat or a branch switch.
    setBuffers((prev) => buffersAfterRefresh(prev, path));
    for (const file of reads.current.keys()) {
      if (file !== path) reads.current.delete(file);
    }
    if (path) void load(path, true);
  }, [tick, path, load]);

  useEffect(() => {
    if (media || fileView === "diff") {
      onDirty?.(path, false);
      return;
    }
    if (!buf) return;
    onDirty?.(path, dirty);
  }, [buf, dirty, fileView, media, onDirty, path]);

  useEffect(() => {
    setMediaMeta(null);
  }, [path]);

  useEffect(() => {
    if (
      !workspace ||
      !path ||
      fileView === "diff" ||
      media ||
      isMcpEditorPath(path) ||
      isSkillEditorPath(path)
    ) {
      setGutterMarks(new Map());
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const [diff, changes] = await Promise.all([
          api.gitDiff(workspace, path),
          api.gitStatus(workspace),
        ]);
        let text = diff;
        if (!text.trim()) {
          const change = changes.find((row) => normalizeGitPath(row.path) === normalizeGitPath(path));
          if (change?.status === "untracked") {
            const contents = buffersRef.current[path]?.original ?? (await api.readFile(workspace, path));
            text = addedFileDiff(path, contents);
          } else if (change?.status === "deleted") {
            try {
              text = deletedFileDiff(path, await api.gitFileAt(workspace, path, "HEAD"));
            } catch {
              text = "";
            }
          }
        }
        const next = gutterMarksFromDiff(parseGitDiff(text));
        if (!cancelled) setGutterMarks((prev) => (sameMarks(prev, next) ? prev : next));
      } catch {
        if (!cancelled) setGutterMarks((prev) => (prev.size === 0 ? prev : new Map()));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [workspace, path, tick, fileView, media]);

  const save = useCallback(async () => {
    const current = buffersRef.current[path];
    if (!current || current.error || current.draft === current.original) return;
    setSaving(true);
    try {
      await writeEditorFile(workspace, path, current.draft);
      reads.current.delete(path);
      setBuffers((prev) => ({
        ...prev,
        [path]: { ...current, original: current.draft, error: null },
      }));
    } catch (e) {
      setBuffers((prev) => ({
        ...prev,
        [path]: { ...current, error: String(e) },
      }));
    } finally {
      setSaving(false);
    }
  }, [path, workspace]);

  // Rebuilding a language or theme reparses and repaints the file, so each keeps its own memo.
  const lang = useMemo(() => languageExtension(path), [path]);
  const theme = useMemo(() => editorTheme(mode), [mode]);
  const gutter = useMemo(() => gitChangeGutter(gutterMarks), [gutterMarks]);

  const extensions = useMemo(() => {
    const saveKey = Prec.highest(
      keymap.of([
        {
          key: "Mod-s",
          preventDefault: true,
          run: () => {
            void save();
            return true;
          },
        },
      ]),
    );
    const selection = EditorView.updateListener.of((update) => {
      if (!update.selectionSet && !update.docChanged && !update.geometryChanged) return;
      const sel = update.state.selection.main;
      if (sel.empty) {
        setSelectionTip(null);
        return;
      }
      const doc = update.state.doc.toString();
      const range = selectionRangeFromOffsets(path, doc, sel.from, sel.to);
      if (!range.text.trim()) {
        setSelectionTip(null);
        return;
      }
      const start = update.view.coordsAtPos(sel.from);
      const end = update.view.coordsAtPos(sel.to);
      if (!start) {
        setSelectionTip(null);
        return;
      }
      setSelectionTip({
        top: start.top,
        left: (start.left + (end?.right ?? start.right)) / 2,
        snippet: selectionPromptSnippet(range),
      });
    });
    return [
      ...(lang ? [lang] : []),
      theme,
      ...(wrapLines ? [editorLineWrapping()] : []),
      gutter,
      saveKey,
      selection,
    ];
  }, [path, lang, theme, save, gutter, wrapLines]);

  const setDraft = useCallback(
    (draft: string) => {
      const current = buffersRef.current[path];
      if (!current) return;
      setBuffers((prev) => (prev[path] ? { ...prev, [path]: { ...prev[path], draft } } : prev));
    },
    [path],
  );

  const draftText = buf?.draft ?? "";
  const shownText = useMemo(() => editorText(draftText), [draftText]);
  const showChrome = editorChromeVisible(fileView, markdownView, Boolean(media), dirty, saving);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-canvas">
      {showChrome ? (
        <div className="flex h-10 shrink-0 items-center justify-end gap-1 border-b border-line/70 bg-sidebar/45 px-2">
          <EditorChromeActions
            fileView={fileView}
            markdownView={markdownView}
            media={Boolean(media)}
            dirty={dirty}
            saving={saving}
            onMarkdownView={onMarkdownView}
            onSave={() => void save()}
          />
        </div>
      ) : null}
      {fileView === "diff" ? (
        <GitDiffView workspace={workspace} path={path} />
      ) : media ? (
        <Media key={`${workspace}\n${path}`} workspace={workspace} path={path} kind={media} onMeta={setMediaMeta} />
      ) : buf?.error ? (
        <div className="min-h-0 flex-1 overflow-auto px-4 py-3 text-[13px] text-err">{buf.error}</div>
      ) : buf && markdownView === "viewer" ? (
        <div className="min-h-0 flex-1 overflow-auto px-6 py-5">
          <div className="mx-auto w-full min-w-0 max-w-[720px]">
            {buf.draft ? (
              <ChatMarkdown text={buf.draft} />
            ) : (
              <p className="m-0 text-[13px] text-muted">Empty file</p>
            )}
          </div>
        </div>
      ) : buf ? (
        <div className="min-h-0 min-w-0 flex-1 [&_.cm-theme]:h-full [&_.cm-editor]:h-full">
          <CodeMirror
            ref={editorRef}
            value={shownText}
            height="100%"
            theme="none"
            basicSetup={BASIC_SETUP}
            extensions={extensions}
            onChange={setDraft}
            className="h-full"
          />
          {selectionTip
            ? createPortal(
                <SelectionChatTooltip
                  top={selectionTip.top}
                  left={selectionTip.left}
                  onSend={() => {
                    onSendToChat?.(selectionTip.snippet);
                    setSelectionTip(null);
                  }}
                  onCopy={() => {
                    void navigator.clipboard.writeText(selectionTip.snippet).catch(() => undefined);
                    setSelectionTip(null);
                  }}
                />,
                document.body,
              )
            : null}
        </div>
      ) : (
        markdownView === "viewer" ? <DocumentSkeleton label="Loading file" centered /> : <CodeSkeleton />
      )}
      <div className="flex h-7 shrink-0 items-center gap-2 border-t border-line/70 bg-sidebar/40 px-3 text-[11px] text-muted">
        <span className="min-w-0 truncate font-mono">
          {isAllDiffPath(path) ? "All changes" : (mcpSourceFromPath(path) ?? skillSourceFromPath(path) ?? path)}
        </span>
        <span className="ml-auto shrink-0 rounded-md bg-wash px-1.5 py-0.5 font-mono text-[10px] tracking-wide uppercase">
          {fileView === "diff"
            ? "Git changes"
            : media
              ? mediaMeta?.label ?? ""
              : `${languageForPath(path) ?? "text"}${dirty ? " · unsaved" : ""}`}
        </span>
      </div>
    </div>
  );
});

/** Save, preview, and the diff note. File names already sit in the top tabs. */
function editorChromeVisible(
  fileView: EditorFileView,
  markdownView: MarkdownOpenMode | null | undefined,
  media: boolean,
  dirty: boolean,
  saving: boolean,
): boolean {
  if (media) return false;
  if (fileView === "diff") return true;
  return Boolean(markdownView) || dirty || saving;
}

function EditorChromeActions({
  fileView,
  markdownView,
  media,
  dirty,
  saving,
  onMarkdownView,
  onSave,
}: {
  fileView: EditorFileView;
  markdownView?: MarkdownOpenMode | null;
  media: boolean;
  dirty: boolean;
  saving: boolean;
  onMarkdownView?: (mode: MarkdownOpenMode) => void;
  onSave: () => void;
}) {
  if (fileView === "diff") {
    return (
      <span className="flex shrink-0 items-center px-2.5 text-[11px] text-muted">Read only</span>
    );
  }
  if (media) return null;

  const showSave = dirty || saving;
  const shortcut = isMacOS() ? "⌘S" : "Ctrl+S";

  return (
    <div className="flex shrink-0 items-center gap-1.5 px-2">
      {markdownView ? (
        <div
          className="flex rounded-[7px] bg-wash p-0.5"
          role="radiogroup"
          aria-label="Markdown view"
        >
          {(
            [
              { id: "editor", label: "Edit", icon: "pencil", title: "Edit source" },
              { id: "viewer", label: "Preview", icon: "eye", title: "Preview rendered Markdown" },
            ] as const
          ).map((opt) => {
            const on = markdownView === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={on}
                title={opt.title}
                onClick={() => onMarkdownView?.(opt.id)}
                className={`flex items-center gap-1 rounded-[5px] px-2 py-[3px] text-[11px] ${
                  on ? "bg-canvas text-ink shadow-sm" : "text-muted hover:text-ink"
                }`}
              >
                <Symbol name={opt.icon} className="size-3" />
                <span>{opt.label}</span>
              </button>
            );
          })}
        </div>
      ) : null}
      {markdownView && showSave ? <span className="h-3.5 w-px shrink-0 bg-line" aria-hidden /> : null}
      {showSave ? (
        <button
          type="button"
          disabled={!dirty || saving}
          title={`Save ${shortcut}`}
          onClick={onSave}
          className="shrink-0 rounded-[6px] bg-accent px-2 py-[3px] text-[11px] font-medium text-on-accent hover:opacity-90 disabled:opacity-50"
        >
          {saving ? "Saving…" : "Save"}
        </button>
      ) : null}
    </div>
  );
}

function SelectionChatTooltip({
  top,
  left,
  onSend,
  onCopy,
}: {
  top: number;
  left: number;
  onSend: () => void;
  onCopy: () => void;
}) {
  const x = Math.min(Math.max(12, left), window.innerWidth - 12);
  const y = Math.max(8, top - 8);
  return (
    <div
      role="toolbar"
      aria-label="Selection actions"
      className={`fixed z-50 flex items-center gap-0.5 px-1 py-0.5 ${popoverClass}`}
      style={{ top: y, left: x, transform: "translate(-50%, -100%)" }}
      onMouseDown={(ev) => ev.preventDefault()}
    >
      <button
        type="button"
        onClick={onSend}
        className="rounded-md px-2 py-1 text-[12px] text-ink hover:bg-wash"
      >
        Send to chat
      </button>
      <button
        type="button"
        aria-label="Copy"
        title="Copy"
        onClick={onCopy}
        className="flex size-7 items-center justify-center rounded-md text-muted hover:bg-wash hover:text-ink"
      >
        <Symbol name="copy" className="size-3.5" />
      </button>
    </div>
  );
}

async function readEditorFile(workspace: string, file: string): Promise<string> {
  const mcp = mcpSourceFromPath(file);
  if (mcp) {
    const rel = userMcpRel(mcp);
    if (rel) return api.readUserMcp(rel);
    return api.readFile(workspace, mcp);
  }
  const skill = skillSourceFromPath(file);
  if (skill) {
    const rel = userSkillRel(skill);
    if (rel) return api.readUserSkill(rel);
    return api.readFile(workspace, skill);
  }
  return api.readFile(workspace, file);
}

async function writeEditorFile(workspace: string, file: string, contents: string): Promise<void> {
  const mcp = mcpSourceFromPath(file);
  if (mcp) {
    const rel = userMcpRel(mcp);
    if (rel) {
      await api.writeUserMcp(rel, contents);
      return;
    }
    await api.writeFile(workspace, mcp, contents);
    return;
  }
  const skill = skillSourceFromPath(file);
  if (skill) {
    const rel = userSkillRel(skill);
    if (rel) {
      await api.writeUserSkill(rel, contents);
      return;
    }
    await api.writeFile(workspace, skill, contents);
    return;
  }
  await api.writeFile(workspace, file, contents);
}

function languageExtension(path: string) {
  const name = editorTabTitle(path).toLowerCase();
  const i = name.lastIndexOf(".");
  const ext = i > 0 ? name.slice(i + 1) : "";
  const table = langs as Record<string, () => Extension>;
  if (typeof table[ext] === "function") return table[ext]();
  return null;
}

function useWrapLines(): boolean {
  const [on, setOn] = useState(() => loadWrapLines());
  useEffect(() => subscribePrefs(() => setOn(loadWrapLines())), []);
  return on;
}

function useThemeMode(): "light" | "dark" {
  const [mode, setMode] = useState<"light" | "dark">(() =>
    document.documentElement.dataset.themeMode === "dark" ? "dark" : "light",
  );
  useEffect(() => {
    const el = document.documentElement;
    const sync = () => setMode(el.dataset.themeMode === "dark" ? "dark" : "light");
    const obs = new MutationObserver(sync);
    obs.observe(el, { attributes: true, attributeFilter: ["data-theme-mode"] });
    return () => obs.disconnect();
  }, []);
  return mode;
}
