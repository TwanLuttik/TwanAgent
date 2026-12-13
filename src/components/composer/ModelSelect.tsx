import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { motion } from "motion/react";
import { contextWindowLabel } from "../../lib/context";
import { formatTokenPrice, modelPrice, modelPriceLabel } from "../../lib/model-price";
import { providerProfile, type ProviderId } from "../../lib/provider";
import type { Model } from "../../lib/tauri";
import { Symbol } from "../Symbol";
import { menuSurfaceClass } from "../ui/styles";
import { menuFixedStyle, MODEL_MENU_EASE, readMenuAnchor, sameMenuAnchor, scrollMenuRow, type MenuAnchor } from "./menuEase";

const PROVIDER_ORDER: ProviderId[] = ["xai", "anthropic", "minimax", "openai"];

const PROVIDERS: { id: ProviderId; label: string; icon: string }[] = [
  { id: "xai", label: "Grok", icon: "logo.grok" },
  { id: "anthropic", label: "Claude", icon: "logo.claude" },
  { id: "minimax", label: "MiniMax", icon: "logo.minimax" },
  { id: "openai", label: "OpenAI", icon: "logo.openai" },
];

const FAVORITES_KEY = "twanagent.model-favorites";

export function orderModels(models: Model[]): Model[] {
  return [...models].sort((a, b) => {
    const left = PROVIDER_ORDER.indexOf(modelProvider(a));
    const right = PROVIDER_ORDER.indexOf(modelProvider(b));
    return (left < 0 ? PROVIDER_ORDER.length : left) - (right < 0 ? PROVIDER_ORDER.length : right);
  });
}

function modelLocked(model: Model, providers: string[] | null): boolean {
  if (!providers) return false;
  return !providers.includes(modelProvider(model));
}

function modelProvider(model: Model): ProviderId {
  if (model.provider === "anthropic" || model.provider === "xai" || model.provider === "minimax" || model.provider === "openai") {
    return model.provider;
  }
  return providerProfile(model.id).id;
}

function contextSizeLabel(tokens: number): string {
  return contextWindowLabel(tokens).replace(/k$/, "K");
}

function providerAtListTop(list: HTMLElement): ProviderId | null {
  const rows = list.querySelectorAll<HTMLElement>("[data-provider]");
  if (!rows.length) return null;
  const edge = list.getBoundingClientRect().top + 12;
  let current: ProviderId | null = null;
  for (const row of rows) {
    const provider = row.dataset.provider;
    if (provider !== "xai" && provider !== "anthropic" && provider !== "minimax" && provider !== "openai") continue;
    if (row.getBoundingClientRect().top <= edge) current = provider;
    else if (!current) return provider;
    else break;
  }
  return current;
}

function providerIconClass(id: ProviderId, on: boolean): string {
  if (!on) return "text-muted hover:bg-wash hover:text-ink";
  if (id === "anthropic") return "bg-wash-strong text-[#d97757]";
  if (id === "minimax") return "bg-wash-strong text-ink";
  if (id === "openai") return "bg-wash-strong text-[#10a37f]";
  return "bg-wash-strong text-ink";
}

function readFavorites(): string[] {
  try {
    const raw = localStorage.getItem(FAVORITES_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function writeFavorites(ids: string[]) {
  localStorage.setItem(FAVORITES_KEY, JSON.stringify(ids));
}

export function ModelSelect({
  models,
  value,
  onChange,
  lockedProviders = null,
}: {
  models: Model[];
  value: string;
  onChange: (id: string) => void;
  lockedProviders?: string[] | null;
}) {
  const [open, setOpen] = useState(false);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [activeProvider, setActiveProvider] = useState<ProviderId | null>(null);
  const [favorites, setFavorites] = useState<string[]>([]);
  const ref = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  const holdScroll = useRef(false);
  const [menuAbove, setMenuAbove] = useState(true);
  const selected = models.find((row) => row.id === value);
  const shown = orderModels(models);
  const listToken = shown.map((row) => row.id).join("\n");
  const preview = shown.find((row) => row.id === previewId) ?? selected ?? shown[0] ?? null;
  const providers = PROVIDERS.filter((row) => shown.some((model) => modelProvider(model) === row.id));
  const sectionStart = new Set<string>();
  {
    let previous: ProviderId | null = null;
    for (const row of shown) {
      const provider = modelProvider(row);
      if (provider === previous) continue;
      sectionStart.add(row.id);
      previous = provider;
    }
  }

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const node = button.current;
      if (!node) return;
      const next = readMenuAnchor(node, 320);
      setMenuAbove(next.above);
      setAnchor((prev) => (sameMenuAnchor(prev, next.anchor) ? prev : next.anchor));
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  const wasOpen = useRef(false);
  useEffect(() => {
    const justOpened = open && !wasOpen.current;
    wasOpen.current = open;
    if (!justOpened) return;
    setPreviewId(value);
    setActiveProvider(selected ? modelProvider(selected) : null);
    setFavorites(readFavorites());
    const frame = window.requestAnimationFrame(() => {
      const node = list.current;
      const row = node?.querySelector<HTMLElement>("[data-current='true']");
      if (node && row) scrollMenuRow(node, row);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, models, value]);

  useEffect(() => {
    if (!open) return;
    function onDoc(ev: MouseEvent) {
      const target = ev.target as Node;
      if (ref.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    }
    function onKey(ev: globalThis.KeyboardEvent) {
      if (ev.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onDoc);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const node = list.current;
    if (!node) return;
    const read = () => {
      if (holdScroll.current) return;
      const next = providerAtListTop(node);
      setActiveProvider((current) => (current === next ? current : next));
    };
    read();
    node.addEventListener("scroll", read, { passive: true });
    return () => node.removeEventListener("scroll", read);
  }, [open, listToken]);

  function jumpProvider(id: ProviderId) {
    const node = list.current;
    const target = node?.querySelector<HTMLElement>(`[data-provider-section="${id}"]`);
    if (!node || !target) return;
    holdScroll.current = true;
    setActiveProvider(id);
    const first = shown.find((row) => modelProvider(row) === id);
    if (first) setPreviewId(first.id);
    const top = node.scrollTop + target.getBoundingClientRect().top - node.getBoundingClientRect().top;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    node.scrollTo({ top: Math.max(0, top), behavior: reduce ? "auto" : "smooth" });
    window.setTimeout(() => {
      holdScroll.current = false;
      const next = providerAtListTop(node);
      setActiveProvider((current) => (current === next ? current : next));
    }, reduce ? 0 : 450);
  }

  function toggleFavorite(id: string) {
    setFavorites((current) => {
      const next = current.includes(id) ? current.filter((row) => row !== id) : [...current, id];
      writeFavorites(next);
      return next;
    });
  }

  return (
    <div className="relative" ref={ref}>
      <button
        ref={button}
        type="button"
        title="Model"
        aria-expanded={open}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setOpen((current) => !current)}
        className={`flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-1 text-[11px] transition-colors duration-150 ease-out hover:bg-wash motion-reduce:transition-none ${
          open ? "bg-wash text-ink" : "text-muted hover:text-ink"
        }`}
      >
        {selected ? <ModelIcon model={selected} className="size-3" /> : null}
        <span className="max-w-[132px] truncate">{selected?.name ?? "Model"}</span>
        <Symbol name="chevron.down" className="size-2.5 opacity-70" />
      </button>
      {open && anchor
        ? createPortal(
          <motion.div
            ref={menuRef}
            role="menu"
            initial={{ opacity: 0, y: menuAbove ? 6 : -6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.16, ease: MODEL_MENU_EASE }}
            style={menuFixedStyle(anchor, menuAbove, "left")}
            className={`z-[70] ${menuAbove ? "origin-bottom-left" : "origin-top-left"}`}
          >
            <div className={`flex h-80 w-[560px] overflow-hidden ${menuSurfaceClass}`}>
              <div className="flex w-11 shrink-0 flex-col items-center gap-1 border-r border-line/70 py-2" role="group" aria-label="Model providers">
                {providers.map((row) => {
                  const on = activeProvider === row.id;
                  const locked = lockedProviders != null && !lockedProviders.includes(row.id);
                  return (
                    <button
                      key={row.id}
                      type="button"
                      aria-pressed={on}
                      aria-label={row.label}
                      title={locked ? `${row.label} is not available on this server` : row.label}
                      onClick={() => jumpProvider(row.id)}
                      className={`flex size-8 cursor-pointer items-center justify-center rounded-lg transition-colors duration-150 ${
                        locked && !on ? "text-muted/35 hover:bg-wash" : providerIconClass(row.id, on)
                      }`}
                    >
                      <Symbol name={row.icon} colored={row.id === "minimax"} className="size-4" />
                    </button>
                  );
                })}
              </div>
              <div ref={list} className="min-h-0 min-w-0 flex-1 overflow-y-auto py-2 pr-1.5 pl-2.5">
                {shown.length ? (
                  shown.map((row) => {
                    const current = row.id === value;
                    const hot = preview?.id === row.id;
                    const locked = modelLocked(row, lockedProviders);
                    const price = modelPrice(row.id, row.name);
                    const provider = modelProvider(row);
                    return (
                      <button
                        key={row.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={current}
                        data-current={current ? "true" : undefined}
                        data-provider={provider}
                        data-provider-section={sectionStart.has(row.id) ? provider : undefined}
                        disabled={locked}
                        title={locked ? "This server does not have this provider key" : undefined}
                        onMouseEnter={() => setPreviewId(row.id)}
                        onClick={() => {
                          if (locked) return;
                          onChange(row.id);
                          setOpen(false);
                        }}
                        className={`flex h-8 w-full items-center gap-2.5 rounded-[7px] pr-2 pl-2.5 text-left text-[13px] ${
                          locked
                            ? "cursor-not-allowed text-muted/45"
                            : `cursor-pointer ${hot ? "bg-select text-ink" : "text-ink hover:bg-wash"}`
                        }`}
                      >
                        <span className="flex size-4 shrink-0 items-center justify-center">
                          <ModelIcon model={row} className="size-3.5" />
                        </span>
                        <span className="min-w-0 flex-1 truncate">{row.name}</span>
                        {price ? (
                          <span className="shrink-0 text-[12px] font-normal text-muted tabular-nums">{modelPriceLabel(price)}</span>
                        ) : null}
                        <Symbol name="checkmark" className={`size-3.5 shrink-0 text-ink ${current ? "opacity-100" : "opacity-0"}`} />
                      </button>
                    );
                  })
                ) : (
                  <p className="px-3 py-2 text-[12px] text-muted">No models</p>
                )}
              </div>
              {preview ? (
                <ModelDetail
                  model={preview}
                  favorite={favorites.includes(preview.id)}
                  onFavorite={() => toggleFavorite(preview.id)}
                />
              ) : null}
            </div>
          </motion.div>,
          document.body,
        )
        : null}
    </div>
  );
}

function ModelDetail({ model, favorite, onFavorite }: { model: Model; favorite: boolean; onFavorite: () => void }) {
  const price = modelPrice(model.id, model.name);
  const context = contextSizeLabel(model.context_window ?? 0);
  return (
    <div className="relative flex w-[232px] shrink-0 flex-col border-l border-line/70">
      <div className="relative px-3.5 pt-3.5 pb-2">
        <DetailWash model={model} />
        <div className="relative flex items-center gap-2 text-[13px] font-medium text-ink">
          <ModelIcon model={model} className="size-3.5" />
          <span className="min-w-0 truncate">{model.name}</span>
        </div>
      </div>
      <div className="flex flex-1 flex-col gap-2 px-3.5 pt-1 pb-3 text-[12px]">
        {context ? <Spec label="Context" value={context} /> : null}
        {price ? <Spec label="Input per 1M" value={formatTokenPrice(price.input)} /> : null}
        {price ? <Spec label="Output per 1M" value={formatTokenPrice(price.output)} /> : null}
      </div>
      <div className="mt-auto px-2 pb-2">
        <button
          type="button"
          onClick={onFavorite}
          className="flex h-8 w-full cursor-pointer items-center justify-center gap-1.5 rounded-[8px] border border-line/70 text-[12px] text-ink hover:bg-wash"
        >
          <span aria-hidden className="text-[14px] leading-none">
            {favorite ? "–" : "+"}
          </span>
          {favorite ? "Remove from favorites" : "Add to favorites"}
        </button>
      </div>
    </div>
  );
}

function Spec({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-muted">{label}</span>
      <span className="text-ink tabular-nums">{value}</span>
    </div>
  );
}

function modelAccent(model: Model): string {
  const id = modelProvider(model);
  if (id === "anthropic") return "#d97757";
  if (id === "openai") return "#10a37f";
  if (id === "minimax") return "#e2167e";
  return "#f4f4f5";
}

function DetailWash({ model }: { model: Model }) {
  const accent = modelAccent(model);
  const amount = modelProvider(model) === "minimax" ? "28%" : "48%";
  const background = `radial-gradient(120% 95% at 100% 0%, color-mix(in srgb, ${accent} ${amount}, transparent), transparent 72%)`;
  return <div aria-hidden className="pointer-events-none absolute inset-x-0 top-0 h-40" style={{ background }} />;
}

function ModelIcon({ model, className }: { model: Model; className?: string }) {
  const id = modelProvider(model);
  const symbol = id === "anthropic" ? "logo.claude" : id === "minimax" ? "logo.minimax" : id === "openai" ? "logo.openai" : "logo.grok";
  const color = id === "anthropic" ? "text-[#d97757]" : id === "openai" ? "text-[#10a37f]" : "text-current";
  return <Symbol name={symbol} colored={id === "minimax"} className={`${className ?? "size-3.5"} shrink-0 ${color}`} />;
}
