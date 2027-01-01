import { useEffect, useId, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { HexColorPicker } from "react-colorful";
import {
  exportThemeText,
  flipCustomTheme,
  generateTheme,
  importThemeText,
  loadStoredCustom,
  modeOf,
  parseAccent,
  PRESET_META,
  PRESETS,
  randomCustomTheme,
  setTheme,
  themeShare,
  toCustom,
  type ThemeMode,
  type ThemeSelection,
  type ThemeShare,
  type ThemeTokens,
} from "../lib/theme";
import { cn } from "../lib/cn";
import { Symbol } from "./Symbol";
import { Button, IconButton } from "./ui/button";
import { Segmented } from "./ui/nav";
import { controlTransition, focusRing, popoverClass } from "./ui/styles";

type ColorKey = "accent" | "canvas" | "sidebar";

const FIELDS: { key: ColorKey; label: string }[] = [
  { key: "accent", label: "Accent" },
  { key: "canvas", label: "Background" },
  { key: "sidebar", label: "Sidebar" },
];

/** The colors on screen right now, so a preview follows a fade without rendering again. */
const LIVE = {
  canvas: "var(--color-canvas)",
  sidebar: "var(--color-sidebar)",
  panel: "var(--color-panel)",
  inset: "var(--color-inset)",
  line: "var(--color-line)",
  ink: "var(--color-ink)",
  muted: "var(--color-muted)",
  accent: "var(--color-accent)",
  onAccent: "var(--color-on-accent)",
  select: "var(--color-select)",
  washStrong: "var(--color-wash-strong)",
};

type PreviewTokens = typeof LIVE;

const MODES = [
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
] as const;

const HISTORY = 12;

function Bar({ color, width, className }: { color: string; width: string; className?: string }) {
  return <span className={cn("block h-[3px] shrink-0 rounded-full", className)} style={{ background: color, width }} />;
}

/** A tiny window in the theme's colors: sidebar, a few lines of chat, and the composer. */
function Preview({ t }: { t: PreviewTokens }) {
  return (
    <span
      aria-hidden
      className="flex h-[68px] overflow-hidden rounded-[8px]"
      style={{ background: t.canvas }}
    >
      <span className="flex w-[30%] shrink-0 flex-col gap-[5px] px-[5px] py-2" style={{ background: t.sidebar }}>
        <span className="-mx-0.5 flex h-2.5 items-center rounded-[3px] px-1" style={{ background: t.washStrong }}>
          <Bar color={t.ink} width="80%" className="opacity-70" />
        </span>
        <Bar color={t.muted} width="70%" className="ml-0.5 opacity-60" />
        <Bar color={t.muted} width="55%" className="ml-0.5 opacity-60" />
        <Bar color={t.muted} width="75%" className="ml-0.5 opacity-60" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-[5px] p-2">
        <Bar color={t.ink} width="55%" className="opacity-80" />
        <Bar color={t.muted} width="90%" className="opacity-60" />
        <Bar color={t.muted} width="70%" className="opacity-60" />
        <span
          className="mt-auto flex h-4 items-center justify-between rounded-[5px] pr-[3px] pl-1.5"
          style={{ background: t.panel, boxShadow: `inset 0 0 0 1px ${t.inset}` }}
        >
          <Bar color={t.muted} width="35%" className="opacity-50" />
          <span className="size-2.5 rounded-full" style={{ background: t.accent }} />
        </span>
      </span>
    </span>
  );
}

function ThemeCard({
  label,
  tokens,
  selected,
  custom = false,
  onClick,
}: {
  label: string;
  tokens: PreviewTokens;
  selected: boolean;
  custom?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      onClick={onClick}
      className={cn(
        "group/theme min-w-0 cursor-pointer rounded-[10px] text-left",
        controlTransition,
        focusRing,
        selected ? "text-ink" : "text-muted hover:text-ink",
      )}
    >
      <span
        className={cn(
          "relative block rounded-[8px] outline-offset-2 transition-[outline-color,transform] duration-200 group-active/theme:scale-[0.97] motion-reduce:transition-none",
          "outline-2 outline-solid",
          selected ? "outline-accent" : "outline-transparent group-hover/theme:outline-ink/15",
        )}
      >
        <Preview t={tokens} />
        <span aria-hidden className="pointer-events-none absolute inset-0 rounded-[8px] ring-1 ring-ink/10 ring-inset" />
      </span>
      <span className="mt-2 flex h-4 items-center gap-1 px-0.5 text-[12px]">
        <span className={cn("truncate", selected && "font-medium")}>{label}</span>
        {selected ? (
          <Symbol name="checkmark.circle.fill" className="ml-auto size-3.5 shrink-0 text-accent" />
        ) : custom ? (
          <Symbol name="paintbrush" className="ml-auto size-3 shrink-0 opacity-70" />
        ) : null}
      </span>
    </button>
  );
}

function resolveCustom(sel: ThemeSelection): ThemeShare {
  if (sel.id === "custom") return themeShare(sel);
  const stored = loadStoredCustom();
  return themeShare(stored ? { id: "custom", ...stored } : toCustom(sel));
}

function ColorField({
  label,
  value,
  shown,
  onCommit,
}: {
  label: string;
  value: string;
  /** Color painted in the swatch. */
  shown: string;
  onCommit: (hex: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const pickerId = useId();

  useEffect(() => {
    if (!open) return;
    function place() {
      const anchor = rootRef.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const width = popRef.current?.offsetWidth ?? 220;
      const height = popRef.current?.offsetHeight ?? 196;
      const margin = 8;
      let left = rect.left;
      let top = rect.bottom + 6;
      if (left + width > window.innerWidth - margin) left = window.innerWidth - margin - width;
      if (left < margin) left = margin;
      if (top + height > window.innerHeight - margin && rect.top - 6 - height >= margin) {
        top = rect.top - 6 - height;
      }
      setPos({ left, top });
    }
    place();
    const frame = requestAnimationFrame(place);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function onPointer(e: PointerEvent) {
      const target = e.target as Node;
      if (rootRef.current?.contains(target) || popRef.current?.contains(target)) return;
      setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  function settle() {
    const parsed = draft == null ? null : parseAccent(draft);
    if (parsed && parsed !== value) onCommit(parsed);
    setDraft(null);
  }

  const invalid = draft != null && !parseAccent(draft);
  return (
    <div
      ref={rootRef}
      className={cn(
        "relative flex min-w-0 items-center gap-2.5 rounded-[10px] p-1.5 pr-2.5",
        controlTransition,
        open ? "bg-ink/[0.08]" : "bg-ink/[0.04] hover:bg-ink/[0.07]",
        "focus-within:ring-2",
        invalid ? "focus-within:ring-err/40" : "focus-within:ring-accent/30",
      )}
    >
      <button
        type="button"
        aria-label={`${label} color`}
        aria-expanded={open}
        aria-controls={pickerId}
        onClick={() => setOpen((on) => !on)}
        // The click area covers the tile. The hex field sits above it.
        className="size-9 shrink-0 cursor-pointer rounded-[7px] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-ink)_14%,transparent)] outline-none after:absolute after:inset-0"
        style={{ background: shown }}
      />
      <label className="block min-w-0 flex-1">
        <span className="block truncate text-[11px] leading-tight text-muted">{label}</span>
        <input
          value={draft ?? value}
          spellCheck={false}
          autoComplete="off"
          maxLength={7}
          aria-label={`${label} hex`}
          aria-invalid={invalid || undefined}
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => {
            const next = e.target.value;
            setDraft(next);
            // Three digits are often the start of six, so short codes wait for Enter.
            const parsed = /^#?[0-9a-f]{6}$/i.test(next.trim()) ? parseAccent(next) : null;
            if (parsed) onCommit(parsed);
          }}
          onBlur={settle}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
          }}
          className="relative block w-[8ch] max-w-full bg-transparent font-mono text-[12px] leading-5 text-ink outline-none"
        />
      </label>
      {open &&
        createPortal(
          <div
            ref={popRef}
            data-escape-layer
            id={pickerId}
            role="dialog"
            aria-label={`${label} picker`}
            className={`color-picker fixed z-[90] p-2.5 ${popoverClass}`}
            style={{ left: pos?.left ?? -9999, top: pos?.top ?? 0, visibility: pos ? "visible" : "hidden" }}
          >
            <HexColorPicker
              color={value}
              onChange={(hex) => {
                const parsed = parseAccent(hex);
                if (!parsed) return;
                setDraft(null);
                onCommit(parsed);
              }}
            />
          </div>,
          document.body,
        )}
    </div>
  );
}

const STRIP: { key: keyof PreviewTokens & keyof ThemeTokens; label: string; grow: number }[] = [
  { key: "sidebar", label: "Sidebar", grow: 2 },
  { key: "canvas", label: "Background", grow: 3 },
  { key: "panel", label: "Cards", grow: 2 },
  { key: "inset", label: "Fields", grow: 1.5 },
  { key: "muted", label: "Secondary text", grow: 1.5 },
  { key: "ink", label: "Text", grow: 1.5 },
  { key: "accent", label: "Accent", grow: 3 },
  { key: "select", label: "Selection", grow: 1.5 },
];

/** Every main color the theme derives from the three chosen ones. */
function PaletteStrip({ tokens }: { tokens: ThemeTokens }) {
  return (
    <div className="relative flex h-6 overflow-hidden rounded-[7px]" role="img" aria-label="Generated palette">
      {STRIP.map(({ key, label, grow }) => (
        <span key={key} title={`${label} ${tokens[key]}`} style={{ flexGrow: grow, flexBasis: 0, background: LIVE[key] }} />
      ))}
      <span className="pointer-events-none absolute inset-0 rounded-[7px] ring-1 ring-ink/10 ring-inset" />
    </div>
  );
}

export function ThemePicker({
  value,
  onChange,
}: {
  value: ThemeSelection;
  onChange: (next: ThemeSelection) => void;
}) {
  const custom = resolveCustom(value);
  const customTokens = generateTheme(custom.mode, custom);
  const isCustom = value.id === "custom";
  const [history, setHistory] = useState<ThemeSelection[]>([]);
  const [turns, setTurns] = useState(0);

  function choose(next: ThemeSelection, smooth = true) {
    onChange(next);
    setTheme(next, { smooth });
  }

  function setColor(key: ColorKey, hex: string) {
    choose({ id: "custom", ...custom, [key]: hex }, false);
  }

  function setMode(mode: ThemeMode) {
    if (mode !== custom.mode) choose(flipCustomTheme(custom, mode));
  }

  function regenerate() {
    setHistory((rows) => [...rows.slice(1 - HISTORY), value]);
    setTurns((n) => n + 1);
    choose(randomCustomTheme(modeOf(value), Math.random, themeShare(value).accent));
  }

  function undo() {
    const prev = history[history.length - 1];
    if (!prev) return;
    setHistory(history.slice(0, -1));
    choose(prev);
  }

  const spin: CSSProperties = { transform: `rotate(${turns * 360}deg)` };

  return (
    <div className="grid gap-4">
      <div className="grid grid-cols-5 gap-3" role="listbox" aria-label="Theme">
        {PRESET_META.map((preset) => (
          <ThemeCard
            key={preset.id}
            label={preset.label}
            tokens={PRESETS[preset.id]}
            selected={value.id === preset.id}
            onClick={() => choose({ id: preset.id })}
          />
        ))}
        <ThemeCard
          label="Custom"
          custom
          tokens={isCustom ? LIVE : customTokens}
          selected={isCustom}
          onClick={() => {
            if (!isCustom) choose({ id: "custom", ...custom });
          }}
        />
      </div>

      {isCustom ? (
        <div className="grid gap-3 rounded-[12px] bg-ink/[0.03] p-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="mr-auto pl-0.5 text-[13px] font-medium text-ink">Custom palette</span>
            <Segmented look="flat" label="Custom theme mode" value={custom.mode} options={MODES} onChange={setMode} />
            {history.length ? (
              <IconButton tone="flat" label="Previous palette" onClick={undo}>
                <Symbol name="git.discard" className="size-3.5" />
              </IconButton>
            ) : null}
            <Button size="sm" onClick={regenerate}>
              <span className="flex transition-transform duration-500 ease-out motion-reduce:transition-none" style={spin}>
                <Symbol name="arrow.2.circlepath" className="size-3.5" />
              </span>
              Regenerate
            </Button>
          </div>
          <PaletteStrip tokens={customTokens} />
          <div className="grid grid-cols-3 gap-2">
            {FIELDS.map(({ key, label }) => (
              <ColorField
                key={key}
                label={label}
                value={custom[key]}
                shown={LIVE[key]}
                onCommit={(hex) => setColor(key, hex)}
              />
            ))}
          </div>
        </div>
      ) : null}

      <ShareRow
        text={exportThemeText(themeShare(value))}
        onImport={(next) => choose(next)}
        onGenerate={isCustom ? undefined : regenerate}
      />
    </div>
  );
}

function ShareRow({
  text,
  onImport,
  onGenerate,
}: {
  text: string;
  onImport: (next: ThemeSelection) => void;
  onGenerate?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [importing, setImporting] = useState(false);
  const [draft, setDraft] = useState("");
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1400);
    return () => window.clearTimeout(timer);
  }, [copied]);

  function close() {
    setImporting(false);
    setDraft("");
    setFailed(false);
  }

  function apply(raw: string) {
    const next = importThemeText(raw);
    if (!next) {
      setFailed(true);
      return;
    }
    close();
    onImport(next);
  }

  if (importing) {
    return (
      <form
        className="grid gap-1.5"
        onSubmit={(e) => {
          e.preventDefault();
          apply(draft);
        }}
      >
        <div className="flex items-center gap-2">
          <input
            autoFocus
            value={draft}
            spellCheck={false}
            autoComplete="off"
            aria-label="Theme text to import"
            aria-invalid={failed || undefined}
            placeholder="Paste a theme, such as twanagent-theme dark #836ed8 #1a191f #23222b"
            onChange={(e) => {
              setDraft(e.target.value);
              setFailed(false);
            }}
            onPaste={(e) => {
              // A one-line field drops the line breaks that labeled themes need.
              const pasted = e.clipboardData.getData("text");
              if (importThemeText(pasted)) {
                e.preventDefault();
                apply(pasted);
              }
            }}
            className={cn(
              "h-8 min-w-0 flex-1 rounded-[8px] bg-ink/[0.05] px-2.5 font-mono text-[12px] text-ink outline-none placeholder:font-sans placeholder:text-muted focus:ring-2",
              failed ? "focus:ring-err/40" : "focus:ring-accent/30",
            )}
          />
          <Button size="sm" onClick={close}>
            Cancel
          </Button>
          <Button size="sm" type="submit" variant="primary" disabled={!draft.trim()}>
            Import
          </Button>
        </div>
        {failed ? (
          <p role="alert" className="m-0 text-[12px] text-err">
            That text is not a theme. It needs a mode and three colors.
          </p>
        ) : null}
      </form>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        size="sm"
        title={text}
        onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied(true), () => undefined)}
      >
        <Symbol name={copied ? "checkmark" : "doc.on.doc"} className={cn("size-3.5", copied && "text-ok")} />
        {copied ? "Copied" : "Copy theme"}
      </Button>
      <Button size="sm" onClick={() => setImporting(true)}>
        <Symbol name="square.and.arrow.down" className="size-3.5" />
        Import theme
      </Button>
      {onGenerate ? (
        <Button size="sm" className="ml-auto" onClick={onGenerate}>
          <Symbol name="sparkles" className="size-3.5" />
          Generate theme
        </Button>
      ) : null}
    </div>
  );
}
