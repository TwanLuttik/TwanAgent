import { useEffect, useRef, useState } from "react";
import { afterInput, afterQuiet } from "../lib/after-input";
import { withModule } from "../lib/lazy-module";
import { xtermLib, type XTerm, type XtermLib } from "../lib/xterm-lazy";
import { shellSessionId, type ShellSession } from "../lib/shell-sessions";
import { shellSessions } from "../lib/shell-terminal";
import { browserFitClock, createPaneFitGate, onPaneFit, paneLayoutMoving } from "../lib/terminal-fit";
import { attachTerminalLinks, attachXtermInput } from "../lib/term-io";
import { openUrl } from "../lib/tauri";

/** One xterm per shell. It outlives the component, so returning to a project does not rebuild it. */
type TermView = {
  id: string;
  node: HTMLDivElement;
  term: XTerm;
  fit: InstanceType<XtermLib["FitAddon"]>;
  theme: string;
  error: string | null;
  onError: ((error: string | null) => void) | null;
  attached: boolean;
  dispose: () => void;
};

const KEPT_VIEWS = 6;
/** Oldest first. */
const views = new Map<string, TermView>();

export function hasTerminalView(workspace: string, sessionKey: string): boolean {
  return views.has(shellSessionId(workspace, sessionKey));
}

function dropView(view: TermView) {
  if (views.get(view.id) === view) views.delete(view.id);
  view.dispose();
}

function errorOf(session: ShellSession): string | null {
  return session.phase === "error" ? session.error : null;
}

function createView({ XTerm, FitAddon }: XtermLib, id: string, workspace: string, host: HTMLElement): TermView {
  const node = document.createElement("div");
  node.style.height = "100%";
  node.style.width = "100%";
  host.appendChild(node);
  const theme = xtermTheme();
  const term = new XTerm({
    cursorBlink: true,
    fontSize: 12,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
    theme,
    scrollback: 4000,
    macOptionClickForcesSelection: true,
    rightClickSelectsWord: true,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(node);
  fit.fit();

  let gone = false;
  let written = 0;
  const setError = (error: string | null) => {
    view.error = error;
    view.onError?.(error);
  };
  const unsub = shellSessions.subscribe((ev) => {
    if (ev.type === "disposed") {
      if (ev.id === id) dropView(view);
      return;
    }
    if (ev.type === "data") {
      if (ev.id !== id) return;
      term.write(ev.chunk);
      written += ev.chunk.length;
      return;
    }
    if (ev.session.id === id) setError(errorOf(ev.session));
  });
  attachXtermInput(
    term,
    (data) => shellSessions.write(id, data),
    (data) => shellSessions.writeBytes(id, data),
  );
  const detachLinks = attachTerminalLinks(term, (url) => void openUrl(url));
  term.onResize(({ cols, rows }) => {
    if (!paneIsShown(node)) return;
    shellSessions.resize(id, cols, rows);
  });
  const view: TermView = {
    id,
    node,
    term,
    fit,
    theme: JSON.stringify(theme),
    error: null,
    onError: null,
    attached: false,
    dispose: () => {
      if (gone) return;
      gone = true;
      unsub();
      detachLinks();
      term.dispose();
      node.remove();
    },
  };
  void (async () => {
    const session = await shellSessions.open(id, workspace, term.cols, term.rows);
    if (gone) return;
    setError(errorOf(session));
    shellSessions.resize(id, term.cols, term.rows);
    if (session.buffer.length > written) {
      const pending = session.buffer.slice(written);
      term.write(pending);
      written += pending.length;
    }
  })();
  views.set(id, view);
  for (const old of [...views.values()]) {
    if (views.size <= KEPT_VIEWS) break;
    if (!old.attached && old !== view) dropView(old);
  }
  return view;
}

function syncTheme(view: TermView) {
  const theme = xtermTheme();
  const key = JSON.stringify(theme);
  if (key === view.theme) return;
  view.theme = key;
  view.term.options.theme = theme;
}

export function Terminal({
  workspace,
  sessionKey,
  active,
}: {
  workspace: string;
  sessionKey: string;
  active: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const viewRef = useRef<TermView | null>(null);
  const buildNow = useRef<(() => void) | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const [error, setError] = useState<string | null>(null);
  const id = shellSessionId(workspace, sessionKey);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    let stopWatch: (() => void) | null = null;
    const attach = (view: TermView) => {
      viewRef.current = view;
      view.attached = true;
      view.onError = setError;
      setError(view.error);
      stopWatch = watchTerminalBox(el, () => view.fit.fit());
      if (activeRef.current) view.term.focus();
    };
    let kept = views.get(id);
    if (kept) {
      const phase = shellSessions.get(id)?.phase;
      // A shell that ended starts again, as it did when every visit built a new view.
      if (phase === "running" || phase === "starting") {
        views.delete(id);
        views.set(id, kept);
        el.appendChild(kept.node);
        syncTheme(kept);
        attach(kept);
      } else {
        dropView(kept);
        kept = undefined;
      }
    }
    let cancelIdle = () => {};
    let cancelLoad = () => {};
    if (!kept) {
      // Opening xterm measures fonts on the main thread. Wait until a click on
      // the conversation can land first. Cancel keeps a fast project switch from
      // constructing a shell for the folder we already left.
      const build = () => {
        buildNow.current = null;
        cancelIdle();
        cancelLoad = withModule(xtermLib, (lib) => {
          if (!viewRef.current) attach(createView(lib, id, workspace, el));
        });
      };
      buildNow.current = build;
      cancelIdle = activeRef.current ? afterInput(build) : afterQuiet(build);
    }
    return () => {
      cancelIdle();
      cancelLoad();
      buildNow.current = null;
      stopWatch?.();
      const view = viewRef.current;
      viewRef.current = null;
      if (!view) return;
      view.attached = false;
      view.onError = null;
      view.node.remove();
    };
  }, [workspace, id]);

  const wasActive = useRef(active);
  useEffect(() => {
    // Picking the tab does not wait. Arriving with it already open does.
    if (active && !wasActive.current) buildNow.current?.();
    wasActive.current = active;
    if (!active) return;
    const frame = requestAnimationFrame(() => {
      const view = viewRef.current;
      if (!view) return;
      if (host.current && host.current.clientWidth > 0) view.fit.fit();
      view.term.focus();
      syncTheme(view);
    });
    return () => cancelAnimationFrame(frame);
  }, [active]);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-panel">
      {error ? <p className="px-3 py-2 text-[12px] text-err">{error}</p> : null}
      <div
        ref={host}
        className="term min-h-0 flex-1 px-1.5"
        onMouseDown={() => viewRef.current?.term.focus()}
      />
    </div>
  );
}

export function paneIsShown(el: HTMLElement): boolean {
  return el.clientWidth > 0 && el.clientHeight > 0 && !el.closest("[inert]");
}

/** Fit on a real size change, and once more when a pane drag or slide ends. */
export function watchTerminalBox(el: HTMLElement, fit: () => void): () => void {
  const gate = createPaneFitGate({
    clock: browserFitClock(),
    moving: () => paneLayoutMoving(el),
    shown: () => paneIsShown(el),
    fit,
  });
  const ro = new ResizeObserver(() => gate.noteResize());
  ro.observe(el);
  const stopFit = onPaneFit(() => gate.settle());
  return () => {
    gate.dispose();
    ro.disconnect();
    stopFit();
  };
}

function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/** xterm knocks an opaque selection color down to 30%. An alpha keeps the accent visible. */
function accentFill(alpha: number): string {
  const hex = /^#([0-9a-f]{6})$/i.exec(cssVar("--color-accent"));
  const value = hex ? parseInt(hex[1], 16) : 0x007aff;
  const r = (value >> 16) & 255;
  const g = (value >> 8) & 255;
  const b = value & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function xtermTheme() {
  return {
    background: cssVar("--color-panel") || "#f5f5f7",
    foreground: cssVar("--color-ink") || "#3f3f42",
    cursor: cssVar("--color-ink") || "#3f3f42",
    cursorAccent: cssVar("--color-panel") || "#f5f5f7",
    selectionBackground: accentFill(0.85),
    selectionInactiveBackground: accentFill(0.55),
    selectionForeground: cssVar("--color-on-accent") || "#ffffff",
  };
}
