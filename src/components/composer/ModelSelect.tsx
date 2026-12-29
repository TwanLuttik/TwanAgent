import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { motion } from "motion/react";
import { contextWindowLabel } from "../../lib/context";
import { DEFAULT_CLAUDE_ACCOUNT, defaultAccountLabel, type ClaudeAccountList } from "../../lib/claude-accounts";
import { accountForProvider, writeAccountForProvider } from "../../lib/provider-account";
import type { ProviderAccountList } from "../../lib/provider-accounts";
import { FAVORITES_SECTION, modelSections, rowKey, stepRow } from "../../lib/model-menu";
import { formatTokenPrice, modelPrice, modelPriceTitle } from "../../lib/model-price";
import { providerProfile, type ProviderId } from "../../lib/provider";
import * as api from "../../lib/tauri";
import type { Model } from "../../lib/tauri";
import { isMacOS } from "../WindowButtons";
import { Symbol } from "../Symbol";
import { composerChipClass } from "../ui/styles";
import { menuFixedStyle, MODEL_MENU_EASE, readMenuAnchor, sameMenuAnchor, scrollMenuRow, type MenuAnchor } from "./menuEase";

const PROVIDER_ORDER: ProviderId[] = ["xai", "anthropic", "minimax", "openai", "deepseek"];

const PROVIDERS: { id: ProviderId; label: string; icon: string; tint: string }[] = [
  { id: "xai", label: "Grok", icon: "logo.grok", tint: "" },
  { id: "anthropic", label: "Claude", icon: "logo.claude", tint: "text-[#d97757]" },
  { id: "minimax", label: "MiniMax", icon: "logo.minimax", tint: "" },
  { id: "openai", label: "OpenAI", icon: "logo.openai", tint: "text-[#10a37f]" },
  { id: "deepseek", label: "DeepSeek", icon: "logo.deepseek", tint: "text-[#4d6bfe]" },
];

const FAVORITES_KEY = "twanagent.model-favorites";
const MENU_WIDTH = 420;
const MENU_HEIGHT = 400;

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
  if (
    model.provider === "anthropic" ||
    model.provider === "xai" ||
    model.provider === "minimax" ||
    model.provider === "openai" ||
    model.provider === "deepseek"
  ) {
    return model.provider;
  }
  return providerProfile(model.id).id;
}

function ModelIcon({ model, className }: { model: Model; className?: string }) {
  const id = modelProvider(model);
  const provider = PROVIDERS.find((row) => row.id === id) ?? PROVIDERS[0];
  return <Symbol name={provider.icon} colored={id === "minimax"} className={`${className ?? "size-3.5"} shrink-0 ${provider.tint || "text-current"}`} />;
}

function modelGroup(model: Model) {
  const key = modelProvider(model);
  return { key, label: PROVIDERS.find((row) => row.id === key)?.label ?? "Other" };
}

function contextSizeLabel(tokens: number): string {
  return contextWindowLabel(tokens).replace(/k$/, "K");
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

function findRow(list: HTMLElement | null, key: string | null): HTMLElement | null {
  if (!list || !key) return null;
  for (const row of list.querySelectorAll<HTMLElement>("[data-row]")) if (row.dataset.row === key) return row;
  return null;
}

type AccountChoice = { id: string; label: string };

const NAMED_PROVIDERS: ProviderId[] = ["xai", "minimax", "openai", "deepseek"];

/** Named logins plus Default. One login is not a choice, so the switch stays hidden. */
function providerAccounts(
  provider: ProviderId,
  claude: ClaudeAccountList | null,
  connectionEmail: string | null,
  logins: Partial<Record<ProviderId, ProviderAccountList>>,
): AccountChoice[] {
  if (provider === "anthropic") {
    if (!claude || claude.accounts.length === 0) return [];
    return [
      { id: DEFAULT_CLAUDE_ACCOUNT, label: defaultAccountLabel(connectionEmail, claude.saved_key) },
      ...claude.accounts.map((account) => ({ id: account.id, label: account.label })),
    ];
  }
  const list = logins[provider];
  if (!list || list.accounts.length === 0) return [];
  return [
    { id: DEFAULT_CLAUDE_ACCOUNT, label: defaultAccountLabel(null, list.saved_key) },
    ...list.accounts.map((account) => ({ id: account.id, label: account.label })),
  ];
}

export function ModelSelect({
  models,
  value,
  onChange,
  lockedProviders = null,
  onAccountsChange: _onAccountsChange,
  accountId = "",
  onAccount,
}: {
  models: Model[];
  value: string;
  onChange: (id: string) => void;
  lockedProviders?: string[] | null;
  /** A provider account changed, so the model list may need a fresh read. */
  onAccountsChange?: () => void;
  /** Logins stored on this chat. Empty is Default for every provider. */
  accountId?: string;
  /** Store the login on this chat. Absent on a server chat, which keeps the saved key. */
  onAccount?: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [activeSection, setActiveSection] = useState<string | null>(null);
  const [favorites, setFavorites] = useState<string[]>([]);
  const [claude, setClaude] = useState<ClaudeAccountList | null>(null);
  const [logins, setLogins] = useState<Partial<Record<ProviderId, ProviderAccountList>>>({});
  const [connectionEmail, setConnectionEmail] = useState<string | null>(null);
  const [accountOpen, setAccountOpen] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  const holdScroll = useRef(0);
  const anchorRow = useRef<{ key: string; top: number } | null>(null);
  const [menuAbove, setMenuAbove] = useState(true);
  const selected = models.find((row) => row.id === value);
  const shown = orderModels(models);
  const sections = open ? modelSections(shown, favorites, query, modelGroup) : [];
  const rows = sections.flatMap((section) => section.models.map((model) => ({ key: rowKey(section.key, model.id), model })));
  const usable = rows.filter((row) => !modelLocked(row.model, lockedProviders));
  const hotKey = rows.some((row) => row.key === activeKey) ? activeKey : null;
  const pinned = sections[0]?.key === FAVORITES_SECTION ? sections[0].models.slice(0, 9) : [];
  function close() {
    setOpen(false);
  }

  function toggle() {
    if (open) {
      close();
      return;
    }
    const saved = readFavorites();
    const first = modelSections(shown, saved, "", modelGroup);
    const home = first.find((section) => section.models.some((row) => row.id === value)) ?? first[0];
    setFavorites(saved);
    setQuery("");
    setAccountOpen(null);
    setActiveKey(selected && home ? rowKey(home.key, selected.id) : null);
    setActiveSection((first[0]?.key === FAVORITES_SECTION ? first[0] : home)?.key ?? null);
    setOpen(true);
  }

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const node = button.current;
      if (!node) return;
      const next = readMenuAnchor(node, MENU_HEIGHT);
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

  useEffect(() => {
    if (!open) return;
    let gone = false;
    void api
      .claudeAccounts()
      .then((list) => {
        if (!gone) setClaude(list);
      })
      .catch(() => undefined);
    void Promise.all(
      NAMED_PROVIDERS.map(async (provider) => [provider, await api.providerAccounts(provider)] as const),
    )
      .then((rows) => {
        if (gone) return;
        const next: Partial<Record<ProviderId, ProviderAccountList>> = {};
        for (const [provider, list] of rows) next[provider] = list;
        setLogins(next);
      })
      .catch(() => undefined);
    void api
      .claudeCliInfo()
      .then((info) => {
        if (!gone) setConnectionEmail(info.logged_in ? info.email : null);
      })
      .catch(() => undefined);
    return () => {
      gone = true;
    };
  }, [open]);

  const mounted = open && anchor !== null;
  useLayoutEffect(() => {
    const field = search.current;
    const node = list.current;
    if (!mounted || !field || !node) return;
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    field.focus({ preventScroll: true });
    // Favorites lead the list, so the menu opens on them.
    if (node.querySelector<HTMLElement>("[data-section]")?.dataset.section !== FAVORITES_SECTION) {
      const row = node.querySelector<HTMLElement>("[data-current='true']");
      if (row) {
        const offset = row.getBoundingClientRect().top - node.getBoundingClientRect().top;
        if (offset + row.offsetHeight > node.clientHeight) {
          holdScroll.current = Date.now() + 100;
          node.scrollTop += offset - (node.clientHeight - row.offsetHeight) / 2;
        }
      }
    }
    return () => {
      const now = document.activeElement;
      if (before?.isConnected && (now === field || !now || now === document.body || menuRef.current?.contains(now) || !now.isConnected)) {
        queueMicrotask(() => {
          const after = document.activeElement;
          if (!after || after === document.body) before.focus({ preventScroll: true });
        });
      }
    };
  }, [mounted]);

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

  // Starring adds a row above. Keep the row under the pointer where it was.
  useLayoutEffect(() => {
    const held = anchorRow.current;
    anchorRow.current = null;
    const node = list.current;
    const row = held && findRow(node, held.key);
    if (!held || !node || !row || node.scrollTop <= 0) return;
    holdScroll.current = Date.now() + 100;
    node.scrollTop += row.getBoundingClientRect().top - held.top;
  }, [favorites]);

  function followScroll() {
    const node = list.current;
    if (!node || Date.now() < holdScroll.current) return;
    const edge = node.getBoundingClientRect().top + 28;
    const groups = [...node.querySelectorAll<HTMLElement>("[data-section]")];
    let current = groups[0]?.dataset.section ?? null;
    for (const group of groups) {
      if (group.getBoundingClientRect().top <= edge) current = group.dataset.section ?? current;
      else break;
    }
    if (node.scrollTop > 0 && node.scrollTop + node.clientHeight >= node.scrollHeight - 2) {
      current = groups[groups.length - 1]?.dataset.section ?? current;
    }
    setActiveSection(current);
  }

  function jumpTo(key: string) {
    const node = list.current;
    const groups = node ? [...node.querySelectorAll<HTMLElement>("[data-section]")] : [];
    const target = groups.find((group) => group.dataset.section === key);
    if (!node || !target) return;
    const top = target === groups[0] ? 0 : node.scrollTop + target.getBoundingClientRect().top - node.getBoundingClientRect().top - 8;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    holdScroll.current = Date.now() + (reduce ? 100 : 700);
    setActiveSection(key);
    node.scrollTo({ top: Math.max(0, top), behavior: reduce ? "auto" : "smooth" });
  }

  function toggleFavorite(id: string, key: string | null) {
    const row = findRow(list.current, key);
    anchorRow.current = row && key ? { key, top: row.getBoundingClientRect().top } : null;
    const next = favorites.includes(id) ? favorites.filter((item) => item !== id) : [...favorites, id];
    writeFavorites(next);
    setFavorites(next);
  }

  function pick(model: Model) {
    if (modelLocked(model, lockedProviders)) return;
    onChange(model.id);
    close();
  }

  function pickAccount(provider: ProviderId, id: string) {
    if (!onAccount) return;
    const next = writeAccountForProvider(accountId, provider, id);
    setAccountOpen(null);
    if (next === (accountId.trim() === "default" ? "" : accountId.trim())) return;
    onAccount(next);
  }

  function searchFor(text: string) {
    setQuery(text);
    setAccountOpen(null);
    const found = modelSections(shown, favorites, text, modelGroup);
    const hit = text.trim()
      ? found.flatMap((section) => section.models.map((model) => ({ key: rowKey(section.key, model.id), model }))).find((row) => !modelLocked(row.model, lockedProviders))
      : null;
    setActiveKey(hit?.key ?? null);
    setActiveSection(found[0]?.key ?? null);
    if (list.current) list.current.scrollTop = 0;
  }

  function onSearchKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    const command = isMacOS() ? event.metaKey : event.ctrlKey;
    if (command && /^[1-9]$/.test(event.key)) {
      const model = pinned[Number(event.key) - 1];
      if (!model) return;
      event.preventDefault();
      event.stopPropagation();
      pick(model);
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = stepRow(usable.map((row) => row.key), hotKey, event.key === "ArrowDown" ? 1 : -1);
      setActiveKey(next);
      const row = findRow(list.current, next);
      if (list.current && row) scrollMenuRow(list.current, row);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const row = rows.find((item) => item.key === hotKey);
      if (row) pick(row.model);
    } else if (event.key === "Escape" && query) {
      event.stopPropagation();
      searchFor("");
    }
  }

  const rail = sections.map((section) => {
    const provider = PROVIDERS.find((row) => row.id === section.key);
    return { key: section.key, label: section.label, icon: provider?.icon ?? "star.fill", tint: provider ? provider.tint : "text-warn" };
  });
  const shortcut = isMacOS() ? "⌘" : "Ctrl ";
  // Sized for the full list, so the menu holds still while search narrows it.
  const pinnedCount = shown.filter((row) => favorites.includes(row.id)).length;
  const fullGroups = new Set(shown.map(modelProvider)).size + (pinnedCount ? 1 : 0);
  const wanted = Math.max(260, Math.min(MENU_HEIGHT, 90 + (shown.length + pinnedCount) * 33 + fullGroups * 40));

  return (
    <div className="relative" ref={ref}>
      <button
        ref={button}
        type="button"
        title="Model"
        aria-expanded={open}
        onMouseDown={(event) => event.preventDefault()}
        onClick={toggle}
        className={`${composerChipClass} ${open ? "bg-wash text-ink" : "text-ink/80 hover:bg-wash hover:text-ink"}`}
      >
        {selected ? <ModelIcon model={selected} className="size-3" /> : null}
        <span className="max-w-[132px] truncate font-medium">{selected?.name ?? "Model"}</span>
        <Symbol name="chevron.down" className="size-2.5 opacity-50" />
      </button>
      {open && anchor
        ? createPortal(
          <motion.div
            ref={menuRef}
            role="dialog"
            aria-label="Choose a model"
            initial={{ opacity: 0, y: menuAbove ? 8 : -8, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={{ duration: 0.18, ease: MODEL_MENU_EASE }}
            style={{
              ...menuFixedStyle({ ...anchor, left: Math.min(anchor.left, window.innerWidth - MENU_WIDTH - 8) }, menuAbove, "left"),
              width: MENU_WIDTH,
              maxWidth: "calc(100vw - 16px)",
              height: Math.min(wanted, Math.max(240, (menuAbove ? anchor.top : window.innerHeight - anchor.bottom) - 16)),
              [menuAbove ? "marginBottom" : "marginTop"]: 6,
            }}
            onMouseDown={(event) => {
              if (event.target !== search.current) event.preventDefault();
            }}
            className={`model-menu z-[70] flex flex-col overflow-hidden ${menuAbove ? "origin-bottom-left" : "origin-top-left"}`}
          >
            <div className="flex h-11 shrink-0 items-center gap-2.5 border-b border-ink/8 px-4">
              <Symbol name="magnifyingglass" className="size-3.5 shrink-0 text-muted" />
              <input
                ref={search}
                value={query}
                onChange={(event) => searchFor(event.target.value)}
                onKeyDown={onSearchKey}
                placeholder="Search models"
                aria-label="Search models"
                role="combobox"
                aria-expanded
                aria-controls="model-menu-list"
                spellCheck={false}
                autoComplete="off"
                autoCorrect="off"
                className="h-full min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-muted"
              />
              {query ? (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => searchFor("")}
                  className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full bg-wash text-muted hover:text-ink"
                >
                  <Symbol name="xmark" className="size-2.5" />
                </button>
              ) : null}
            </div>
            <div className="flex min-h-0 flex-1">
              <div className="no-scrollbar flex w-12 shrink-0 flex-col items-center gap-1 overflow-y-auto border-r border-ink/8 py-2.5" role="group" aria-label="Model providers">
                {rail.map((item, index) => {
                  const on = activeSection === item.key;
                  const locked = item.key !== FAVORITES_SECTION && lockedProviders != null && !lockedProviders.includes(item.key);
                  return (
                    <div key={item.key} className="contents">
                      <button
                        type="button"
                        aria-pressed={on}
                        aria-label={item.label}
                        title={locked ? `${item.label} is not available on this server` : item.label}
                        onClick={() => jumpTo(item.key)}
                        className={`flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-[10px] transition-colors duration-150 ${
                          on ? `bg-wash-strong ${item.tint || "text-ink"}` : locked ? "text-muted/35 hover:bg-wash" : "text-muted hover:bg-wash hover:text-ink"
                        }`}
                      >
                        <Symbol name={item.icon} colored={item.key === "minimax"} className="size-4" />
                      </button>
                      {item.key === FAVORITES_SECTION && index < rail.length - 1 ? <span className="my-0.5 h-px w-5 shrink-0 bg-ink/10" aria-hidden /> : null}
                    </div>
                  );
                })}
              </div>
              <div id="model-menu-list" ref={list} onScroll={followScroll} role="listbox" aria-label="Models" className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto px-2 py-2.5">
                {sections.length ? (
                  sections.map((section) => {
                    const isPinned = section.key === FAVORITES_SECTION;
                    const provider = section.key as ProviderId;
                    const accounts = !isPinned && onAccount ? providerAccounts(provider, claude, connectionEmail, logins) : [];
                    const account = isPinned ? "" : accountForProvider(accountId, provider) || DEFAULT_CLAUDE_ACCOUNT;
                    const chosen = accounts.find((row) => row.id === account) ?? accounts[0];
                    const expanded = accountOpen === section.key;
                    return (
                      <div key={section.key} data-section={section.key} role="group" aria-label={section.label} className="shrink-0">
                        <div className="flex h-6 items-center gap-1.5 px-2.5 pb-1">
                          {isPinned ? <Symbol name="star.fill" className="size-3 shrink-0 text-warn" /> : <ModelIcon model={section.models[0]} className="size-3" />}
                          <span className="min-w-0 flex-1 truncate text-[11px] font-semibold text-muted">{section.label}</span>
                          {accounts.length > 1 && chosen ? (
                            <button
                              type="button"
                              aria-expanded={expanded}
                              aria-label={`${section.label} account`}
                              onClick={() => setAccountOpen(expanded ? null : section.key)}
                              className="flex h-5 max-w-[160px] shrink-0 cursor-pointer items-center gap-1 rounded-full bg-wash px-2 text-[11px] text-ink/80 hover:bg-wash-strong hover:text-ink"
                            >
                              <span className="truncate">{chosen.label}</span>
                              <Symbol name="chevron.down" className={`size-2.5 shrink-0 opacity-60 transition-transform ${expanded ? "rotate-180" : ""}`} />
                            </button>
                          ) : null}
                        </div>
                        {expanded && accounts.length > 1 ? (
                          <div className="mb-1.5 rounded-[10px] bg-wash p-1">
                            {accounts.map((choice) => (
                              <button
                                key={choice.id}
                                type="button"
                                onClick={() => pickAccount(provider, choice.id)}
                                className="flex h-7 w-full cursor-pointer items-center gap-2 rounded-[8px] px-2 text-left text-[12px] text-ink hover:bg-wash-strong"
                              >
                                <span className="min-w-0 flex-1 truncate">{choice.label}</span>
                                {choice.id === chosen?.id ? <Symbol name="checkmark" className="size-3 shrink-0 text-accent" /> : null}
                              </button>
                            ))}
                          </div>
                        ) : null}
                        <div className="flex flex-col gap-px">
                          {section.models.map((model, index) => {
                            const key = rowKey(section.key, model.id);
                            return (
                              <ModelRow
                                key={model.id}
                                rowId={key}
                                model={model}
                                showIcon={isPinned}
                                hint={isPinned && index < 9 ? `${shortcut}${index + 1}` : ""}
                                current={model.id === value}
                                hot={key === hotKey}
                                locked={modelLocked(model, lockedProviders)}
                                favorite={favorites.includes(model.id)}
                                onHover={() => setActiveKey(key)}
                                onPick={() => pick(model)}
                                onFavorite={() => toggleFavorite(model.id, key)}
                              />
                            );
                          })}
                        </div>
                      </div>
                    );
                  })
                ) : (
                  <p className="m-auto text-[12px] text-muted">{query ? `No models match “${query}”` : "No models"}</p>
                )}
              </div>
            </div>
            <div className="flex h-8 shrink-0 items-center gap-3 border-t border-ink/8 px-4 text-[11px] text-muted">
              <span>{favorites.length ? "↑↓ move · ↵ select" : "Star a model to pin it on top"}</span>
              <span className="ml-auto">In / Out per 1M tokens</span>
            </div>
          </motion.div>,
          document.body,
        )
        : null}
    </div>
  );
}

function ModelRow({
  rowId,
  model,
  showIcon,
  hint,
  current,
  hot,
  locked,
  favorite,
  onHover,
  onPick,
  onFavorite,
}: {
  rowId: string;
  model: Model;
  showIcon: boolean;
  hint: string;
  current: boolean;
  hot: boolean;
  locked: boolean;
  favorite: boolean;
  onHover: () => void;
  onPick: () => void;
  onFavorite: () => void;
}) {
  const price = modelPrice(model.id, model.name);
  const context = contextSizeLabel(model.context_window ?? 0);
  return (
    <div
      data-row={rowId}
      data-current={current ? "true" : undefined}
      onMouseMove={() => {
        if (!hot) onHover();
      }}
      className={`group/model flex h-8 items-center rounded-[8px] pr-1.5 text-[13px] transition-colors duration-100 ${
        locked ? "text-muted/45" : hot ? "bg-wash-strong text-ink" : current ? "bg-wash text-ink" : "text-ink/90"
      }`}
    >
      <button
        type="button"
        role="option"
        tabIndex={-1}
        aria-selected={current}
        disabled={locked}
        title={locked ? "This server does not have this provider key" : undefined}
        onClick={onPick}
        className={`flex h-full min-w-0 flex-1 items-center gap-2 pl-2.5 text-left ${locked ? "cursor-not-allowed" : "cursor-pointer"}`}
      >
        {showIcon ? <ModelIcon model={model} className="size-3.5" /> : null}
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className={`min-w-0 truncate ${current ? "font-medium" : ""}`}>{model.name}</span>
          {current ? <Symbol name="checkmark" className="size-3 shrink-0 text-accent" /> : null}
          {context ? <span className="shrink-0 text-[11px] text-muted/80 tabular-nums">{context}</span> : null}
        </span>
        {hint && hot ? (
          <span className="shrink-0 rounded-[5px] bg-wash-strong px-1.5 text-[11px] leading-[18px] text-muted">{hint}</span>
        ) : price ? (
          <span title={modelPriceTitle(price)} className="shrink-0 text-[11px] text-muted tabular-nums">
            {formatTokenPrice(price.input)} <span className="opacity-50">/</span> {formatTokenPrice(price.output)}
          </span>
        ) : null}
      </button>
      <button
        type="button"
        tabIndex={-1}
        aria-pressed={favorite}
        aria-label={favorite ? `Remove ${model.name} from favorites` : `Add ${model.name} to favorites`}
        title={favorite ? "Remove from favorites" : "Add to favorites"}
        onClick={onFavorite}
        className={`ml-1 flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-[6px] transition-opacity hover:bg-wash-strong ${
          favorite ? "text-warn" : hot ? "text-muted hover:text-ink" : "text-muted opacity-0 group-hover/model:opacity-100"
        }`}
      >
        <Symbol name={favorite ? "star.fill" : "star"} className="size-3.5" />
      </button>
    </div>
  );
}
