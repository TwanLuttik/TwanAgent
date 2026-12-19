import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Symbol } from "../components/Symbol";
import { IconButton } from "../components/ui";
import { applyTheme, loadTheme } from "../lib/theme";
import {
  clearUiDebug,
  DEBUG_COLORS,
  loadUiDebug,
  saveUiDebug,
  type DebugColorId,
  type UiDebugState,
} from "../lib/ui-debug";

function shownColor(css: string, override?: string): string {
  if (override) return override;
  const raw = getComputedStyle(document.documentElement).getPropertyValue(css).trim();
  return /^#[0-9a-f]{6}$/i.test(raw) ? raw.toLowerCase() : "#000000";
}

function Slider({
  label,
  min,
  max,
  step,
  value,
  display,
  onChange,
}: {
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  display: string;
  onChange: (value: number) => void;
}) {
  return (
    <label className="grid gap-1">
      <span className="flex items-baseline justify-between text-[12px]">
        <span className="text-muted">{label}</span>
        <span className="text-ink tabular-nums">{display}</span>
      </span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        aria-label={label}
        onChange={(event) => onChange(Number(event.target.value))}
        className="w-full accent-accent"
      />
    </label>
  );
}

/** Dev-only inspector. It stays out of the way so the chat shows the live values. */
export function UiDebugPanel({ onClose }: { onClose: () => void }) {
  const [state, setState] = useState<UiDebugState>(loadUiDebug);
  const [hexDraft, setHexDraft] = useState<Partial<Record<DebugColorId, string>>>({});

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  function commit(next: UiDebugState) {
    setState(next);
    saveUiDebug(next);
  }

  function setColor(id: DebugColorId, value: string) {
    setHexDraft((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    commit({ ...state, colors: { ...state.colors, [id]: value } });
  }

  function reset() {
    clearUiDebug();
    applyTheme(loadTheme());
    setHexDraft({});
    setState(loadUiDebug());
  }

  return createPortal(
    <div
      role="dialog"
      aria-label="UI debug"
      className="fixed top-14 right-3 z-[80] flex max-h-[calc(100%-4.5rem)] w-[280px] flex-col overflow-hidden rounded-[12px] border border-line bg-panel text-ink shadow-[0_16px_40px_rgb(0_0_0/0.28)]"
    >
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-line/70 px-3">
        <h2 className="m-0 min-w-0 flex-1 truncate text-[14px] font-semibold">UI debug</h2>
        <button type="button" onClick={reset} className="text-[12px] text-muted hover:text-ink">
          Reset
        </button>
        <IconButton label="Close" onClick={onClose}>
          <Symbol name="xmark" className="size-3.5" />
        </IconButton>
      </div>
      <div className="no-scrollbar flex min-h-0 flex-1 flex-col gap-5 overflow-auto px-3 py-3">
        <Slider
          label="Text size"
          min={11}
          max={18}
          step={1}
          value={state.text}
          display={`${state.text}px`}
          onChange={(text) => commit({ ...state, text })}
        />
        <Slider
          label="Border radius"
          min={0}
          max={2}
          step={0.05}
          value={state.radius}
          display={`${state.radius.toFixed(2)}×`}
          onChange={(radius) => commit({ ...state, radius })}
        />
        <Slider
          label="Spacing"
          min={0.6}
          max={1.6}
          step={0.05}
          value={state.space}
          display={`${state.space.toFixed(2)}×`}
          onChange={(space) => commit({ ...state, space })}
        />
        <div className="grid gap-2">
          <p className="m-0 text-[12px] text-muted">Colors</p>
          {DEBUG_COLORS.map((color) => {
            const value = shownColor(color.css, state.colors[color.id]);
            const draft = hexDraft[color.id];
            return (
              <label key={color.id} className="flex items-center gap-2">
                <input
                  type="color"
                  aria-label={color.label}
                  value={value}
                  onChange={(event) => setColor(color.id, event.target.value)}
                  className="h-6 w-8 shrink-0 cursor-pointer rounded-[6px] border border-line bg-transparent p-0"
                />
                <span className="min-w-0 flex-1 text-[13px]">{color.label}</span>
                <input
                  type="text"
                  aria-label={`${color.label} hex`}
                  value={draft ?? value}
                  spellCheck={false}
                  onChange={(event) => {
                    const next = event.target.value;
                    setHexDraft((prev) => ({ ...prev, [color.id]: next }));
                    const hex = next.trim();
                    if (/^#[0-9a-fA-F]{6}$/.test(hex)) setColor(color.id, hex);
                  }}
                  className="w-[5.5rem] rounded-[6px] border border-line bg-inset px-1.5 py-1 text-[12px] text-ink"
                />
              </label>
            );
          })}
        </div>
      </div>
    </div>,
    document.body,
  );
}
