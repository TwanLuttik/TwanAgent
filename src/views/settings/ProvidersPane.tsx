import { Fragment, useEffect, useState } from "react";
import { Button } from "../../components/Button";
import { Symbol } from "../../components/Symbol";
import { Dialog, DialogDescription, DialogTitle } from "../../components/ui/dialog";
import { controlTransition } from "../../components/ui/styles";
import { accountUsageMeter, type AccountUsage } from "../../lib/account-usage";
import { useAccountUsage, useClaudeAccountUsages } from "../../lib/account-usage-store";
import { DEFAULT_CLAUDE_ACCOUNT, type ClaudeAccountList } from "../../lib/claude-accounts";
import * as api from "../../lib/tauri";
import { CustomModels } from "./CustomModels";
import { ClaudeAccounts } from "./ClaudeAccounts";
import { ProviderAccounts } from "./ProviderAccounts";
import { Page } from "./SettingsChrome";

export type ProviderCardId = "xai" | "anthropic" | "minimax" | "openai" | "deepseek";

export type ProviderCard = {
  id: ProviderCardId;
  /** Absent for a key-only provider. Those cards must not show a CLI row. */
  cli?: "grokCli" | "claudeCli" | "minimaxCli";
  title: string;
  text: string;
  logo: string;
  markClass: string;
  keyLabel: string;
  keyName: string;
  envName: string;
  placeholder: string;
  save: (key: string) => Promise<{ saved: boolean; env: boolean }>;
  clear: () => Promise<{ saved: boolean; env: boolean }>;
};

/** One card per provider. A new provider is another row here, not another copy of the form. */
export const PROVIDER_CARDS: ProviderCard[] = [
  {
    id: "xai",
    cli: "grokCli",
    title: "Grok",
    text: "xAI models. A detected CLI is an account, and so is a saved key.",
    logo: "logo.grok",
    markClass: "bg-[#1a1a1a] text-white",
    keyLabel: "xAI API key",
    keyName: "xAI",
    envName: "XAI_API_KEY",
    placeholder: "xai-…",
    save: api.setKey,
    clear: api.clearKey,
  },
  {
    id: "anthropic",
    cli: "claudeCli",
    title: "Claude",
    text: "Anthropic models. A detected CLI is an account, and so is a saved key.",
    logo: "logo.claude",
    markClass: "bg-[#d97757] text-[#faf9f5]",
    keyLabel: "Anthropic API key",
    keyName: "Anthropic",
    envName: "ANTHROPIC_API_KEY",
    placeholder: "sk-ant-…",
    save: api.setAnthropicKey,
    clear: api.clearAnthropicKey,
  },
  {
    id: "minimax",
    cli: "minimaxCli",
    title: "MiniMax",
    text: "MiniMax models. A detected CLI is an account, and so is a saved key.",
    logo: "logo.minimax",
    markClass: "bg-wash",
    keyLabel: "MiniMax API key",
    keyName: "MiniMax",
    envName: "MINIMAX_API_KEY",
    placeholder: "sk-…",
    save: api.setMinimaxKey,
    clear: api.clearMinimaxKey,
  },
  {
    id: "openai",
    title: "OpenAI",
    text: "OpenAI models. A saved key is an account. Add another for a different login.",
    logo: "logo.openai",
    markClass: "bg-[#10a37f] text-white",
    keyLabel: "OpenAI API key",
    keyName: "OpenAI",
    envName: "OPENAI_API_KEY",
    placeholder: "sk-…",
    save: api.setOpenAiKey,
    clear: api.clearOpenAiKey,
  },
  {
    id: "deepseek",
    title: "DeepSeek",
    text: "DeepSeek models. A saved key is an account. Add another for a different login.",
    logo: "logo.deepseek",
    markClass: "bg-[#4d6bfe] text-white",
    keyLabel: "DeepSeek API key",
    keyName: "DeepSeek",
    envName: "DEEPSEEK_API_KEY",
    placeholder: "sk-…",
    save: api.setDeepSeekKey,
    clear: api.clearDeepSeekKey,
  },
];

type CliRow = {
  installed: boolean;
  path: string;
  version: string | null;
  logged_in: boolean;
  email: string | null;
  update?: string;
};

function cliCanUpdate(cli: CliRow | null): boolean {
  return Boolean(cli?.installed && cli.update && cli.update !== cli.version);
}

function providerStatusLine(cli: CliRow | null, key: { saved: boolean; env: boolean } | null): string {
  if (!cli && !key) return "Checking…";
  if (cli?.logged_in) {
    return cli.email ? "Authenticated" : "Authenticated · CLI";
  }
  if (key?.saved) return "Authenticated · saved key";
  if (key?.env) return "Authenticated · environment";
  if (cli && !cli.installed) return "CLI not found";
  return "Not signed in";
}

function signedIn(cli: CliRow | null, key: { saved: boolean; env: boolean } | null): boolean {
  return Boolean(cli?.logged_in || key?.saved || key?.env);
}

type AccountItem = {
  id: string;
  label: string;
  active: boolean;
};

function cliAccountLabel(cli: CliRow): string {
  if (cli.logged_in && cli.email) return cli.email;
  return "CLI";
}

/** Logins nested under a provider. A detected CLI and a saved key are both entries. */
function accountItems(
  card: ProviderCard,
  cli: CliRow | null,
  key: { saved: boolean; env: boolean } | null,
  claude: ClaudeAccountList | null,
): AccountItem[] {
  const items: AccountItem[] = [];
  const cliReady = Boolean(cli?.installed && cli.logged_in);
  if (card.id === "anthropic") {
    const defaultActive = (claude?.active ?? DEFAULT_CLAUDE_ACCOUNT) === DEFAULT_CLAUDE_ACCOUNT;
    if (cli?.installed) {
      items.push({
        id: DEFAULT_CLAUDE_ACCOUNT,
        label: cliAccountLabel(cli),
        active: defaultActive,
      });
    }
    if (key?.saved) {
      items.push({
        id: cli?.installed ? "saved-key" : DEFAULT_CLAUDE_ACCOUNT,
        label: "Saved key",
        active: !cli?.installed && defaultActive,
      });
    } else if (key?.env && !cli?.installed) {
      items.push({ id: "env", label: "Environment", active: defaultActive });
    }
    for (const account of claude?.accounts ?? []) {
      const label = account.label.trim();
      if (!label) continue;
      items.push({ id: account.id, label, active: account.active });
    }
    return items;
  }
  if (cli?.installed) items.push({ id: "cli", label: cliAccountLabel(cli), active: cliReady });
  if (key?.saved) items.push({ id: "key", label: "Saved key", active: !cliReady });
  else if (key?.env) items.push({ id: "env", label: "Environment", active: !cliReady });
  return items;
}

const USAGE_COLOR: Partial<Record<ProviderCardId, string>> = {
  xai: "var(--usage-xai, var(--color-ink))",
  anthropic: "#d97757",
  minimax: "#e21680",
  openai: "#10a37f",
};

function usageForAccount(
  provider: ProviderCardId,
  accountId: string,
  sources: {
    xai: AccountUsage | null;
    anthropic: AccountUsage | null;
    minimax: AccountUsage | null;
    openai: AccountUsage | null;
    claude: AccountUsage[];
  },
): AccountUsage | null {
  if (provider === "xai") return sources.xai;
  if (provider === "minimax") return sources.minimax;
  if (provider === "openai") return sources.openai;
  if (provider !== "anthropic") return null;
  return (
    sources.claude.find((row) => row.accountId === accountId) ??
    (accountId === DEFAULT_CLAUDE_ACCOUNT ? sources.anthropic : null)
  );
}

/** A short allowance bar, or the last credit reading when the plan has no window. */
function AccountUsageMeter({ usage, remaining, color }: { usage: AccountUsage | null; remaining: boolean; color: string }) {
  const meter = accountUsageMeter(usage, remaining);
  if (!meter) return null;
  if (meter.used == null) {
    return <span className="truncate text-[11px] tabular-nums text-muted">{meter.label}</span>;
  }
  const used = Math.round(meter.used);
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5" title={meter.label}>
      <span
        className="relative h-1 w-14 overflow-hidden rounded-full bg-wash-strong"
        role="meter"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={used}
        aria-label={meter.label}
      >
        <span className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${used}%`, background: color }} />
      </span>
      <span className="shrink-0 text-[11px] tabular-nums text-muted">{meter.label}</span>
    </span>
  );
}

function keyLine(key: { saved: boolean; env: boolean } | null): string {
  if (!key) return "Checking…";
  if (key.saved) return "Saved";
  if (key.env) return "Environment";
  return "None";
}

function cliLine(card: ProviderCard, cli: CliRow | null): string {
  if (!card.cli) return "—";
  if (!cli) return "Checking…";
  if (!cli.installed) return "Not found";
  return cli.version || "Installed";
}

export function ProvidersPane({
  cards,
  selectedId,
  onSelect,
  statusFor,
  cliFor,
  draftFor,
  onDraft,
  savingId,
  updatingId,
  revealed,
  onToggleReveal,
  onUpdate,
  onUpdateAll,
  onClear,
  onSave,
  onAccountsChange,
  onModelsChange,
}: {
  cards: ProviderCard[];
  selectedId: ProviderCardId;
  onSelect: (id: ProviderCardId) => void;
  statusFor: (card: ProviderCard) => { saved: boolean; env: boolean } | null;
  cliFor: (card: ProviderCard) => CliRow | null;
  draftFor: (card: ProviderCard) => string;
  onDraft: (card: ProviderCard, value: string) => void;
  savingId: ProviderCardId | null;
  updatingId: ProviderCardId | "all" | null;
  revealed: boolean;
  onToggleReveal: () => void;
  onUpdate: (card: ProviderCard) => void;
  onUpdateAll: () => void;
  onClear: (card: ProviderCard) => void;
  onSave: (card: ProviderCard) => void;
  onAccountsChange?: () => void;
  onModelsChange?: () => void;
}) {
  const [claudeList, setClaudeList] = useState<ClaudeAccountList | null>(null);
  const [open, setOpen] = useState(false);
  const grokUsage = useAccountUsage("xai").usage;
  const claudeUsage = useAccountUsage("anthropic").usage;
  const minimaxUsage = useAccountUsage("minimax").usage;
  const openaiUsage = useAccountUsage("openai").usage;
  const claudeLogins = useClaudeAccountUsages().usages;
  function refreshClaudeAccounts() {
    void api.claudeAccounts().then(setClaudeList).catch(() => undefined);
  }
  useEffect(() => {
    refreshClaudeAccounts();
  }, []);
  const selected = cards.find((card) => card.id === selectedId) ?? cards[0];
  const due = cards.filter((card) => card.cli && cliCanUpdate(cliFor(card))).length;
  const updatingAll = updatingId === "all";
  function openCard(card: ProviderCard) {
    onSelect(card.id);
    setOpen(true);
  }
  return (
    <Page
      title="Providers"
      text="A detected CLI and a saved key are accounts. Manage opens the list."
      action={
        <Button
          size="sm"
          disabled={due === 0 || updatingId != null}
          title={due === 0 ? "Every CLI is current" : `Update ${due} ${due === 1 ? "CLI" : "CLIs"}`}
          onClick={onUpdateAll}
        >
          {updatingAll ? "Updating…" : "Update all"}
        </Button>
      }
    >
      <div className="settings-card overflow-x-auto rounded-[10px] border">
        <table className="w-full border-collapse text-left">
          <caption className="sr-only">Model providers</caption>
          <thead>
            <tr className="text-[11px] tracking-wide text-muted">
              <th scope="col" className="px-3.5 py-2 font-medium">Provider</th>
              <th scope="col" className="px-3 py-2 font-medium">Status</th>
              <th scope="col" className="px-3 py-2 font-medium">CLI</th>
              <th scope="col" className="px-3 py-2 font-medium">Key</th>
              <th scope="col" className="px-3 py-2 font-medium">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {cards.map((card) => {
              const cli = cliFor(card);
              const status = statusFor(card);
              const accounts = accountItems(card, cli, status, card.id === "anthropic" ? claudeList : null);
              const rawStatus = providerStatusLine(cli, status);
              const statusText = accounts.length > 0 && rawStatus === "Not signed in" ? "Authenticated" : rawStatus;
              const ready = accounts.length > 0 || signedIn(cli, status);
              return (
                <Fragment key={card.id}>
                <tr
                  className={`cursor-pointer border-t border-line/50 hover:bg-wash/70 ${controlTransition}`}
                  onClick={() => openCard(card)}
                >
                  <th scope="row" className="px-3.5 py-2.5 font-medium">
                    <span className="flex items-center gap-2.5">
                      <span className={`flex size-7 shrink-0 items-center justify-center rounded-lg ${card.markClass}`}>
                        <Symbol name={card.logo} colored className="size-4" />
                      </span>
                      <span className="truncate text-[13px] text-ink">{card.title}</span>
                    </span>
                  </th>
                  <td className={`px-3 py-2.5 text-[12px] ${ready ? "text-ok" : "text-muted"}`}>{statusText}</td>
                  <td className="px-3 py-2.5 text-[12px] text-muted">
                    <span className="inline-flex items-center gap-1.5">
                      <span className={cli && card.cli && !cli.installed ? "text-err" : undefined}>{cliLine(card, cli)}</span>
                      {cliCanUpdate(cli) ? (
                        <button
                          type="button"
                          disabled={updatingId != null}
                          title={`Install ${cli?.update}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            onUpdate(card);
                          }}
                          className="inline-flex items-center gap-0.5 rounded-full bg-ok/15 px-1.5 py-0.5 text-[11px] font-medium text-ok hover:bg-ok/25 disabled:opacity-60"
                        >
                          <Symbol name="arrow.up" className={`size-2.5 ${updatingId === card.id || updatingAll ? "animate-pulse" : ""}`} />
                          {cli?.update}
                        </button>
                      ) : null}
                    </span>
                  </td>
                  <td className={`px-3 py-2.5 text-[12px] ${status?.saved || status?.env ? "text-ink" : "text-muted"}`}>
                    {keyLine(status)}
                  </td>
                  <td className="px-3 py-2.5 text-right">
                    <Button
                      size="sm"
                      onClick={(event) => {
                        event.stopPropagation();
                        openCard(card);
                      }}
                    >
                      Manage
                    </Button>
                  </td>
                </tr>
                {accounts.map((account) => (
                  <tr
                    key={account.id}
                    className={`cursor-pointer border-t border-line/30 hover:bg-wash/70 ${controlTransition}`}
                    onClick={() => openCard(card)}
                  >
                    <th scope="row" className="py-1.5 pr-3.5 pl-14 font-normal">
                      <span className="flex min-w-0 items-center gap-2">
                        <span className={`size-1 shrink-0 rounded-full ${account.active ? "bg-ok" : "bg-muted/50"}`} />
                        <span className="truncate text-[12px] text-ink" title={account.label}>
                          {account.label}
                        </span>
                      </span>
                    </th>
                    <td className="px-3 py-1.5">
                      <span className="flex min-w-0 items-center gap-2">
                        {accounts.length > 1 && account.active ? (
                          <span className="shrink-0 text-[12px] text-ok">In use</span>
                        ) : null}
                        {account.active || accounts.length === 1 ? (
                          <AccountUsageMeter
                            usage={usageForAccount(card.id, account.id, {
                              xai: grokUsage,
                              anthropic: claudeUsage,
                              minimax: minimaxUsage,
                              openai: openaiUsage,
                              claude: claudeLogins,
                            })}
                            remaining={card.id === "minimax"}
                            color={USAGE_COLOR[card.id] ?? "var(--color-ink)"}
                          />
                        ) : null}
                      </span>
                    </td>
                    <td />
                    <td />
                    <td />
                  </tr>
                ))}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      {open && selected ? (
        <Dialog
          label={`Manage ${selected.title}`}
          onClose={() => setOpen(false)}
          width="lg"
          className="max-h-[min(720px,calc(100%-3rem))] overflow-y-auto"
        >
          <div className="mb-4 flex items-center gap-3">
            <span className={`flex size-9 shrink-0 items-center justify-center rounded-lg ${selected.markClass}`}>
              <Symbol name={selected.logo} colored className="size-5" />
            </span>
            <div className="min-w-0">
              <DialogTitle>{selected.title}</DialogTitle>
              <DialogDescription>{selected.text}</DialogDescription>
            </div>
          </div>
          <div className="grid gap-5">
            <ProviderDetail
              card={selected}
              cli={cliFor(selected)}
              status={statusFor(selected)}
              draft={draftFor(selected)}
              onDraft={(value) => onDraft(selected, value)}
              saving={savingId === selected.id}
              updating={updatingId === selected.id || updatingAll}
              revealed={revealed}
              onToggleReveal={onToggleReveal}
              onUpdate={() => onUpdate(selected)}
              onClear={() => onClear(selected)}
              onSave={() => onSave(selected)}
              onClaudeAccount={() => refreshClaudeAccounts()}
              onAccountsChange={onAccountsChange}
            />
            <CustomModels key={selected.id} provider={selected.id} title={selected.title} onChange={onModelsChange} />
          </div>
        </Dialog>
      ) : null}
    </Page>
  );
}

function ProviderDetail({
  card,
  cli,
  status,
  draft,
  onDraft,
  saving,
  updating,
  revealed,
  onToggleReveal,
  onUpdate,
  onClear,
  onSave,
  onClaudeAccount,
  onAccountsChange,
}: {
  card: ProviderCard;
  cli: CliRow | null;
  status: { saved: boolean; env: boolean } | null;
  draft: string;
  onDraft: (value: string) => void;
  saving: boolean;
  updating: boolean;
  revealed: boolean;
  onToggleReveal: () => void;
  onUpdate: () => void;
  onClear: () => void;
  onSave: () => void;
  onClaudeAccount: (label: string | null) => void;
  onAccountsChange?: () => void;
}) {
  const key = {
    saved: Boolean(status?.saved),
    env: Boolean(status?.env) && !status?.saved,
    envName: card.envName,
    placeholder: card.placeholder,
    draft,
    onDraft,
    saving,
    onSave,
    onClear,
  };
  return card.id === "anthropic" ? (
    <ClaudeAccounts
      cli={cli}
      revealed={revealed}
      onToggleReveal={onToggleReveal}
      updating={updating}
      onUpdate={onUpdate}
      savedKey={key.saved}
      envKey={key.env}
      envName={key.envName}
      placeholder={key.placeholder}
      draft={key.draft}
      onDraft={key.onDraft}
      saving={key.saving}
      onSave={key.onSave}
      onClear={key.onClear}
      onActiveLabel={onClaudeAccount}
      onChange={onAccountsChange}
    />
  ) : (
    <ProviderAccounts
      provider={card.id}
      title={card.title}
      cli={card.cli ? cli : null}
      revealed={revealed}
      onToggleReveal={onToggleReveal}
      updating={updating}
      onUpdate={onUpdate}
      placeholder={key.placeholder}
      savedKey={key.saved}
      envKey={key.env}
      envName={key.envName}
      draft={key.draft}
      onDraft={key.onDraft}
      saving={key.saving}
      onSave={key.onSave}
      onClear={key.onClear}
      onChange={onAccountsChange}
    />
  );
}
