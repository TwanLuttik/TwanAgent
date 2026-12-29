import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { motion } from "motion/react";
import { contextWindowLabel } from "../../lib/context";
import { DEFAULT_CLAUDE_ACCOUNT, defaultAccountLabel, type ClaudeAccountList } from "../../lib/claude-accounts";
import { accountForProvider, writeAccountForProvider } from "../../lib/provider-account";
import type { ProviderAccountList } from "../../lib/provider-accounts";
import { formatTokenPrice, modelPrice, modelPriceLabel } from "../../lib/model-price";
import { providerProfile, type ProviderId } from "../../lib/provider";
import * as api from "../../lib/tauri";
import type { Model } from "../../lib/tauri";
import { Symbol } from "../Symbol";
import { menuSurfaceClass } from "../ui/styles";
import { menuFixedStyle, MODEL_MENU_EASE, readMenuAnchor, sameMenuAnchor, scrollMenuRow, type MenuAnchor } from "./menuEase";

const PROVIDER_ORDER: ProviderId[] = ["xai", "anthropic", "minimax", "openai", "deepseek"];

const PROVIDERS: { id: ProviderId; label: string; icon: string }[] = [
  { id: "xai", label: "Grok", icon: "logo.grok" },
  { id: "anthropic", label: "Claude", icon: "logo.claude" },
  { id: "minimax", label: "MiniMax", icon: "logo.minimax" },
  { id: "openai", label: "OpenAI", icon: "logo.openai" },
  { id: "deepseek", label: "DeepSeek", icon: "logo.deepseek" },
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
    if (provider !== "xai" && provider !== "anthropic" && provider !== "minimax" && provider !== "openai" && provider !== "deepseek") continue;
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
  if (id === "deepseek") return "bg-wash-strong text-[#4d6bfe]";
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
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [activeProvider, setActiveProvider] = useState<ProviderId | null>(null);
  const [favorites, setFavorites] = useState<string[]>([]);
  const [claude, setClaude] = useState<ClaudeAccountList | null>(null);
  const [logins, setLogins] = useState<Partial<Record<ProviderId, ProviderAccountList>>>({});
  const [connectionEmail, setConnectionEmail] = useState<string | null>(null);
  const [accountOpen, setAccountOpen] = useState(false);
  const [accountError, setAccountError] = useState("");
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
  const previewProvider = preview ? modelProvider(preview) : null;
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
    setAccountOpen(false);
    setAccountError("");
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
    const frame = window.requestAnimationFrame(() => {
      const node = list.current;
      const row = node?.querySelector<HTMLElement>("[data-current='true']");
      if (node && row) scrollMenuRow(node, row);
    });
    return () => {
      gone = true;
      window.cancelAnimationFrame(frame);
    };
  }, [open, models, value]);

  useEffect(() => {
    setAccountOpen(false);
  }, [previewProvider]);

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

  function pickAccount(id: string) {
    if (!onAccount || !previewProvider) return;
    const next = writeAccountForProvider(accountId, previewProvider, id);
    setAccountOpen(false);
    if (next === (accountId.trim() === "default" ? "" : accountId.trim())) return;
    onAccount(next);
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
            <div className={`flex w-[400px] ${menuSurfaceClass}`}>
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
              <div className="flex min-w-0 flex-1 flex-col">
                {preview ? (
                  <ProviderStrip
                    provider={modelProvider(preview)}
                    model={preview}
                    favorite={favorites.includes(preview.id)}
                    onFavorite={() => toggleFavorite(preview.id)}
                    accounts={
                      onAccount
                        ? providerAccounts(modelProvider(preview), claude, connectionEmail, logins)
                        : []
                    }
                    activeAccount={
                      accountForProvider(accountId, modelProvider(preview)) || DEFAULT_CLAUDE_ACCOUNT
                    }
                    accountOpen={accountOpen}
                    accountBusy={false}
                    accountError={accountError}
                    onToggleAccount={() => setAccountOpen((current) => !current)}
                    onAccount={(id) => void pickAccount(id)}
                  />
                ) : null}
              <div ref={list} className="max-h-64 min-h-0 min-w-0 flex-1 overflow-y-auto py-1.5 pr-1.5 pl-2">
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
              </div>
            </div>
          </motion.div>,
          document.body,
        )
        : null}
    </div>
  );
}

function ProviderStrip({
  provider,
  model,
  favorite,
  onFavorite,
  accounts,
  activeAccount,
  accountOpen,
  accountBusy,
  accountError,
  onToggleAccount,
  onAccount,
}: {
  provider: ProviderId;
  model: Model;
  favorite: boolean;
  onFavorite: () => void;
  accounts: AccountChoice[];
  activeAccount: string;
  accountOpen: boolean;
  accountBusy: boolean;
  accountError: string;
  onToggleAccount: () => void;
  onAccount: (id: string) => void;
}) {
  const price = modelPrice(model.id, model.name);
  const context = contextSizeLabel(model.context_window ?? 0);
  const label = PROVIDERS.find((row) => row.id === provider)?.label ?? "Model";
  const current = accounts.find((row) => row.id === activeAccount) ?? accounts[0];
  return (
    <div className="relative border-b border-line/70 px-2.5 py-2">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink">{label}</span>
        {accounts.length > 1 && current ? (
          <button
            type="button"
            aria-expanded={accountOpen}
            aria-label={`${label} account`}
            disabled={accountBusy}
            onClick={onToggleAccount}
            className="flex h-6 max-w-[148px] shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11px] text-ink hover:bg-wash disabled:opacity-60"
          >
            <span className="truncate">{accountBusy ? "Switching…" : current.label}</span>
            <Symbol name="chevron.down" className="size-2.5 shrink-0 opacity-70" />
          </button>
        ) : null}
        <button
          type="button"
          aria-pressed={favorite}
          title={favorite ? "Remove from favorites" : "Add to favorites"}
          onClick={onFavorite}
          className={`flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md hover:bg-wash ${favorite ? "text-ink" : "text-muted"}`}
        >
          <Symbol name={favorite ? "star.fill" : "star"} className="size-3.5" />
        </button>
      </div>
      <p className="m-0 mt-0.5 flex items-center gap-2 truncate text-[11px] text-muted">
        <span className="min-w-0 truncate text-ink/80">{model.name}</span>
        {context ? <span className="shrink-0 tabular-nums">{context}</span> : null}
        {price ? <span className="shrink-0 tabular-nums">{formatTokenPrice(price.input)} in</span> : null}
        {price ? <span className="shrink-0 tabular-nums">{formatTokenPrice(price.output)} out</span> : null}
      </p>
      {accountError ? <p className="m-0 mt-1 truncate text-[11px] text-err">{accountError}</p> : null}
      {accountOpen && accounts.length > 1 ? (
        <div className="absolute top-full right-2 z-10 mt-1 min-w-[160px] overflow-hidden rounded-lg border border-line/70 bg-canvas py-1 shadow-lg">
          {accounts.map((account) => {
            const on = account.id === activeAccount;
            return (
              <button
                key={account.id}
                type="button"
                onClick={() => onAccount(account.id)}
                className="flex h-7 w-full cursor-pointer items-center gap-2 px-2.5 text-left text-[12px] text-ink hover:bg-wash"
              >
                <span className="min-w-0 flex-1 truncate">{account.label}</span>
                <Symbol name="checkmark" className={`size-3 shrink-0 ${on ? "opacity-100" : "opacity-0"}`} />
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function ModelIcon({ model, className }: { model: Model; className?: string }) {
  const id = modelProvider(model);
  const symbol =
    id === "anthropic"
      ? "logo.claude"
      : id === "minimax"
        ? "logo.minimax"
        : id === "openai"
          ? "logo.openai"
          : id === "deepseek"
            ? "logo.deepseek"
            : "logo.grok";
  const color =
    id === "anthropic" ? "text-[#d97757]" : id === "openai" ? "text-[#10a37f]" : id === "deepseek" ? "text-[#4d6bfe]" : "text-current";
  return <Symbol name={symbol} colored={id === "minimax"} className={`${className ?? "size-3.5"} shrink-0 ${color}`} />;
}
