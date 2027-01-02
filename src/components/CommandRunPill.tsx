import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useShownCommand } from "../hooks/useShownCommand";
import { Spinner } from "./ui/spinner";
import {
  clearCommandRun,
  commandEndLabel,
  commandFailed,
  commandPhase,
  commandPreview,
  commandWritten,
  plainCommandOutput,
  useOtherCommandCount,
  watchCommandRun,
  type CommandPhase,
  type CommandRun,
} from "../lib/command-run";
import { withModule } from "../lib/lazy-module";
import { xtermLib, type XTerm } from "../lib/xterm-lazy";
import { attachTerminalLinks } from "../lib/term-io";
import { openUrl, stopCommand } from "../lib/tauri";
import { formatElapsed } from "../lib/relative-time";
import { MODEL_MENU_EASE as EASE } from "./composer/menuEase";
import { Symbol } from "./Symbol";
import { watchTerminalBox, xtermTheme } from "./Terminal";
import { composerIconClass, composerShellClass, controlTransition, focusRing } from "./ui/styles";

const SWAP = { duration: 0.2, ease: EASE };
const INSTANT = { duration: 0 };

function useMotion<T>(transition: T): T | typeof INSTANT {
  return useReducedMotion() ? INSTANT : transition;
}

/** The running command above one chat's input. It rises in and folds away. */
export const CommandDock = memo(function CommandDock({ chatId }: { chatId: string }) {
  const run = useShownCommand(chatId);
  return (
    // Another chat's card must not animate out over this one.
    <Fold key={chatId} open={run != null} lift>
      {run ? (
        <div className="px-2 pb-2">
          <CommandRunPill run={run} />
        </div>
      ) : null}
    </Fold>
  );
});

/**
 * Eases its height between nothing and its content. A grid row follows content
 * that grows mid-transition, where a measured pixel height would jump at the end.
 */
export function Fold({ open, lift = false, children }: { open: boolean; lift?: boolean; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const kept = useRef<ReactNode>(null);
  if (children) kept.current = children;
  const reduce = useReducedMotion();
  const [mounted, setMounted] = useState(open);
  // Content present on the first render appears in place.
  const [settled, setSettled] = useState(open);
  if (open && !mounted) setMounted(true);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    if (reduce) {
      el.toggleAttribute("data-open", open);
      if (!open) {
        setSettled(false);
        setMounted(false);
      }
      return;
    }
    if (open) {
      // Commit the closed frame so the transition has somewhere to start.
      if (!el.hasAttribute("data-open")) void el.offsetHeight;
      el.setAttribute("data-open", "");
      return;
    }
    el.removeAttribute("data-open");
    const timer = window.setTimeout(() => {
      setSettled(false);
      setMounted(false);
    }, 260);
    return () => window.clearTimeout(timer);
  }, [open, mounted, reduce]);

  if (!mounted && !open) return null;
  return (
    <div ref={box} className="command-fold" data-open={settled ? "" : undefined} data-lift={lift ? "" : undefined} inert={!open}>
      <div className="min-h-0 min-w-0">{children ?? kept.current}</div>
    </div>
  );
}

/** Crossfade one piece of the header in place. */
function Swap({ id, children, className = "" }: { id: string; children: ReactNode; className?: string }) {
  const swap = useMotion(SWAP);
  return (
    <span className={`grid min-w-0 grid-cols-[minmax(0,1fr)] ${className}`}>
      <AnimatePresence initial={false}>
        <motion.span
          key={id}
          initial={{ opacity: 0, y: 5, filter: "blur(2px)" }}
          animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
          exit={{ opacity: 0, y: -5, filter: "blur(2px)" }}
          transition={swap}
          className="col-start-1 row-start-1 flex min-w-0 items-center"
        >
          {children}
        </motion.span>
      </AnimatePresence>
    </span>
  );
}

export function CommandRunPill({ run }: { run: CommandRun }) {
  // Open lives on the run. A local flag resets when the chat remounts, and the
  // finished command then stays up while looking closed.
  const open = run.watching;
  const phase = commandPhase(run);
  const bare = !run.description;
  const title = run.description || run.command.trim().replace(/\s+/g, " ") || "Running command";
  const preview = open ? "" : commandPreview(run.output);
  const status = phase === "background" ? "Background" : commandEndLabel(run);
  const failed = commandFailed(run);
  const others = useOtherCommandCount(run);
  // Have the terminal ready before the output is unfolded.
  useEffect(() => {
    if (!xtermLib.get()) void xtermLib.load().catch(() => undefined);
  }, []);

  return (
    <div className={`${composerShellClass} command-card relative`} role="group" aria-label="Terminal command">
      <div className="flex h-9 items-center gap-0.5 pr-1.5 pl-1.5">
        <button
          type="button"
          aria-expanded={open}
          aria-label={`${open ? "Hide" : "Show"} command output: ${title}`}
          title={bare ? run.command.slice(0, 600) : undefined}
          onClick={() => watchCommandRun(run.id, !open)}
          className={`flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-full pr-2 pl-2 text-left hover:bg-ink/[0.04] ${controlTransition} ${focusRing}`}
        >
          <Swap id={failed ? "failed" : phase} className="w-3.5 shrink-0 justify-items-center">
            <StatusMark phase={phase} failed={failed} stopped={run.end === "stopped"} />
          </Swap>
          <Swap id={run.id} className="flex-1">
            <span className={`min-w-0 truncate ${bare ? "font-mono text-[11.5px] text-ink/90" : "text-[12px] font-medium text-ink/90"} ${preview ? "max-w-[65%] shrink-0" : ""}`}>
              {title}
            </span>
            <span
              className={`ml-2.5 min-w-0 flex-1 truncate font-mono text-[11px] text-muted/80 transition-opacity duration-200 motion-reduce:transition-none ${preview ? "opacity-100" : "opacity-0"}`}
              aria-hidden
            >
              {preview}
            </span>
          </Swap>
          {others > 0 ? (
            <span
              className="shrink-0 rounded-full bg-wash px-1.5 text-[10.5px] leading-[18px] tabular-nums text-muted"
              title={`${others} more ${others === 1 ? "command" : "commands"}`}
            >
              +{others}
            </span>
          ) : null}
          <Swap id={status} className="shrink-0 justify-items-end">
            {status ? (
              <span
                className={`rounded-full px-1.5 text-[10.5px] leading-[18px] whitespace-nowrap ${
                  failed ? "bg-err/10 text-err" : phase === "background" ? "bg-ok/10 text-ok" : "text-muted"
                }`}
              >
                {status}
              </span>
            ) : null}
          </Swap>
          <Elapsed startedAt={run.startedAt} endedAt={run.running ? null : (run.endedAt ?? run.startedAt)} />
          <Symbol
            name="chevron.up"
            className={`size-2.5 shrink-0 text-muted transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${open ? "rotate-180" : ""}`}
          />
        </button>
        <AnimatePresence initial={false}>
          {phase === "background" ? (
            <Action key="stop">
              <button
                type="button"
                aria-label="Stop background command"
                title="Stop"
                onClick={() => {
                  clearCommandRun(run.id);
                  void stopCommand(run.id).catch(() => undefined);
                }}
                className={`${composerIconClass} !size-6 text-muted hover:bg-err/15 hover:text-err`}
              >
                <Symbol name="stop.fill" className="size-2.5" />
              </button>
            </Action>
          ) : phase === "watching" ? (
            <Action key="close">
              <button
                type="button"
                aria-label="Dismiss command"
                title="Dismiss"
                onClick={() => clearCommandRun(run.id)}
                className={`${composerIconClass} !size-6 text-muted hover:bg-wash hover:text-ink`}
              >
                <Symbol name="xmark" className="size-3" />
              </button>
            </Action>
          ) : null}
        </AnimatePresence>
      </div>
      <Fold open={open}>
        <div className="px-1.5 pb-1.5">
          <div className="rounded-[calc(13px*var(--ui-radius))] bg-panel py-2.5 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-ink)_6%,transparent)]">
            <CommandLine key={run.id} command={run.command.trim()} />
            <CommandOutput run={run} />
          </div>
        </div>
      </Fold>
    </div>
  );
}

function Action({ children }: { children: ReactNode }) {
  const swap = useMotion(SWAP);
  return (
    <motion.span
      initial={{ opacity: 0, scale: 0.7, width: 0 }}
      animate={{ opacity: 1, scale: 1, width: 24 }}
      exit={{ opacity: 0, scale: 0.7, width: 0 }}
      transition={swap}
      className="flex shrink-0 justify-center"
    >
      {children}
    </motion.span>
  );
}

function StatusMark({ phase, failed, stopped }: { phase: CommandPhase; failed: boolean; stopped: boolean }) {
  if (phase === "running") {
    return (
      <Spinner className="size-3 text-accent/80" />
    );
  }
  if (phase === "background") {
    return (
      <span className="relative flex size-2" aria-hidden>
        <span className="absolute inset-0 animate-ping rounded-full bg-ok/50 [animation-duration:2.4s] motion-reduce:hidden" />
        <span className="relative size-2 rounded-full bg-ok" />
      </span>
    );
  }
  if (stopped) return <Symbol name="stop.fill" className="size-2.5 text-muted" />;
  return (
    <Symbol
      name={failed ? "exclamationmark.triangle" : "checkmark"}
      className={`size-3.5 ${failed ? "text-err" : "text-ok"}`}
    />
  );
}

/** Ticks every second while the command runs, then holds how long it took. */
const Elapsed = memo(function Elapsed({ startedAt, endedAt }: { startedAt: number; endedAt: number | null }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (endedAt != null) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [startedAt, endedAt]);
  const elapsed = formatElapsed(Math.max(0, (endedAt ?? now) - startedAt));
  return <span className="min-w-5 shrink-0 text-right text-[11px] tabular-nums text-muted/80">{elapsed}</span>;
});

/** The full command. Long ones fold to two lines until clicked. */
function CommandLine({ command }: { command: string }) {
  const text = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState(false);
  const [long, setLong] = useState(false);
  const [copied, setCopied] = useState(false);

  useLayoutEffect(() => {
    const el = text.current;
    if (!el || full) return;
    const read = () => setLong(el.scrollHeight > el.clientHeight + 2);
    read();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [command, full]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1400);
    return () => window.clearTimeout(timer);
  }, [copied]);

  return (
    <div className="mx-3 flex items-start gap-2 border-b border-ink/[0.07] pb-2">
      <span className="font-mono text-[11px] leading-[17px] text-accent select-none" aria-hidden>
        $
      </span>
      <div
        ref={text}
        onClick={() => {
          if (long && !window.getSelection()?.toString()) setFull((value) => !value);
        }}
        className={`min-w-0 flex-1 font-mono text-[11px] leading-[17px] break-words whitespace-pre-wrap text-muted ${
          full ? "max-h-[136px] overflow-y-auto overscroll-contain" : "max-h-[34px] overflow-hidden"
        } ${long ? "cursor-pointer hover:text-ink/80" : ""} ${long && !full ? "command-folded" : ""} ${controlTransition}`}
      >
        {command}
      </div>
      {long ? (
        <button
          type="button"
          aria-expanded={full}
          onClick={() => setFull((value) => !value)}
          className={`shrink-0 cursor-pointer rounded-full px-1.5 text-[10.5px] leading-[18px] text-muted hover:bg-wash hover:text-ink ${controlTransition} ${focusRing}`}
        >
          {full ? "Less" : "More"}
        </button>
      ) : null}
      <button
        type="button"
        aria-label={copied ? "Copied" : "Copy command"}
        title={copied ? "Copied" : "Copy command"}
        onClick={() =>
          void navigator.clipboard
            ?.writeText(command)
            .then(() => setCopied(true))
            .catch(() => undefined)
        }
        className={`-my-0.5 flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full hover:bg-wash ${copied ? "text-ok" : "text-muted hover:text-ink"} ${controlTransition} ${focusRing}`}
      >
        <Symbol name={copied ? "checkmark" : "doc.on.doc"} className="size-3" />
      </button>
    </div>
  );
}

const MAX_ROWS = 12;
const LINE = 16;

function CommandOutput({ run }: { run: CommandRun }) {
  const swap = useMotion(SWAP);
  const empty = !run.output;
  return (
    <div className="relative px-3 pt-2" style={{ minHeight: LINE + 8 }}>
      <AnimatePresence initial={false}>
        {empty ? (
          <motion.p
            key="empty"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={swap}
            className="pointer-events-none absolute inset-x-3 top-2 m-0 text-[11.5px] leading-4 text-muted/70"
          >
            {!run.running ? "No output" : run.background ? "No startup output" : "Waiting for output…"}
          </motion.p>
        ) : null}
      </AnimatePresence>
      <CommandTerminal run={run} empty={empty} />
    </div>
  );
}

/** Close enough for the first frame, before xterm has parsed anything. */
function guessRows(output: string, cols = 80): number {
  if (output.length > 4000) return MAX_ROWS;
  let rows = 0;
  for (const line of plainCommandOutput(output).replace(/\n$/, "").split("\n")) {
    rows += Math.max(1, Math.ceil(line.length / cols));
  }
  return Math.min(MAX_ROWS, rows);
}

/** Rows the buffer has used, counted from the top. */
function usedRows(term: XTerm): number {
  const buffer = term.buffer.active;
  if (buffer.baseY > 0) return MAX_ROWS;
  const y = buffer.cursorY;
  return Math.min(MAX_ROWS, Math.max(1, buffer.cursorX > 0 ? y + 1 : y));
}

/**
 * xterm keeps its full height, so growing never reflows the buffer. A window
 * over it eases open as lines arrive.
 */
function CommandTerminal({ run, empty }: { run: CommandRun; empty: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const written = useRef({ id: "", total: 0 });
  const outputRef = useRef(run);
  outputRef.current = run;
  const [height, setHeight] = useState(() => guessRows(run.output) * LINE);

  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    return withModule(xtermLib, ({ XTerm, FitAddon }) => {
      const theme = xtermTheme();
      const term = new XTerm({
        cursorBlink: false,
        cursorStyle: "bar",
        cursorInactiveStyle: "none",
        disableStdin: true,
        // Pipes end lines with a bare line feed.
        convertEol: true,
        fontSize: 11.5,
        lineHeight: 1.1,
        rows: MAX_ROWS,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
        theme: { ...theme, cursor: "transparent" },
        scrollback: 3000,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    term.textarea?.setAttribute("tabindex", "-1");
    const detachLinks = attachTerminalLinks(term, (url) => void openUrl(url));
    termRef.current = term;
    const fitColumns = () => {
      if (el.clientWidth === 0) return;
      const cols = fit.proposeDimensions()?.cols;
      if (cols && cols !== term.cols) term.resize(cols, MAX_ROWS);
      measure();
    };
    const initial = outputRef.current;
    let ready = !initial.output;
    function measure() {
      const screen = el?.querySelector<HTMLElement>(".xterm-screen")?.offsetHeight ?? 0;
      const line = screen > 0 ? screen / term.rows : LINE;
      setHeight(Math.ceil((ready ? usedRows(term) : guessRows(initial.output, term.cols)) * line));
    }
    const parsed = term.onWriteParsed(() => {
      ready = true;
      measure();
    });
    fitColumns();
    written.current = { id: initial.id, total: commandWritten(initial) };
    if (initial.output) term.write(initial.output);
    const stopWatch = watchTerminalBox(el, fitColumns);
    return () => {
      stopWatch();
      parsed.dispose();
      detachLinks();
      term.dispose();
      termRef.current = null;
      written.current = { id: "", total: 0 };
    };
    });
  }, []);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    const seen = written.current;
    const total = commandWritten(run);
    const fresh = total - seen.total;
    written.current = { id: run.id, total };
    if (seen.id !== run.id || fresh < 0 || fresh > run.output.length) {
      term.reset();
      if (run.output) term.write(run.output);
      return;
    }
    if (fresh > 0) term.write(run.output.slice(run.output.length - fresh));
  }, [run.id, run.output, run.dropped]);

  return (
    <div
      style={{ height: empty ? LINE : height }}
      className={`overflow-clip transition-[height] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${empty ? "invisible" : ""}`}
    >
      <div ref={host} className="command-term term" />
    </div>
  );
}
