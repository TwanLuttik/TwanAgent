import { Fragment, useEffect, useState } from "react";
import { Button } from "../../components/Button";
import { Symbol } from "../../components/Symbol";
import { Dialog, DialogDescription, DialogTitle } from "../../components/ui/dialog";
import { controlTransition } from "../../components/ui/styles";
import { accountUsageMeter, type AccountUsage } from "../../lib/account-usage";
import { useAccountUsage, useClaudeAccountUsages } from "../../lib/account-usage-store";
import { activeAccountLabel, DEFAULT_CLAUDE_ACCOUNT, type ClaudeAccountList } from "../../lib/claude-accounts";
import { maskEmail } from "../../lib/mask";
import * as api from "../../lib/tauri";
import { ClaudeAccounts } from "./ClaudeAccounts";
import { ProviderAccounts } from "./ProviderAccounts";
import { Block, fieldClass, Group, Line, Page } from "./SettingsChrome";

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
    text: "xAI models. Default uses the saved key, then the CLI. A chat can pick another account.",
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
    text: "Anthropic models. Default uses the saved key, then the CLI. Other accounts are in the list below.",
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
    text: "MiniMax models. Default uses the saved key, then the mmx login. A chat can pick another account.",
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
    text: "OpenAI models. Default is the saved key. A chat can pick another account.",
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
    text: "DeepSeek models. Default is the saved key. A chat can pick another account.",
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

/** Logins nested under a provider. Claude lists every saved account, not only the one in use. */
function accountItems(
  card: ProviderCard,
  cli: CliRow | null,
  key: { saved: boolean; env: boolean } | null,
  claude: ClaudeAccountList | null,
): AccountItem[] {
  if (card.id === "anthropic") {
    const items: AccountItem[] = [];
    const defaultLabel = cli?.logged_in && cli.email ? cli.email : cli?.logged_in ? "CLI" : key?.saved ? "Saved key" : key?.env ? "Environment" : null;
    if (defaultLabel) {
      items.push({
        id: DEFAULT_CLAUDE_ACCOUNT,
        label: defaultLabel,
        active: (claude?.active ?? DEFAULT_CLAUDE_ACCOUNT) === DEFAULT_CLAUDE_ACCOUNT,
      });
    }
    for (const account of claude?.accounts ?? []) {
      const label = account.label.trim();
      if (!label) continue;
      items.push({ id: account.id, label, active: account.active });
    }
    return items;
  }
  if (cli?.logged_in && cli.email) return [{ id: "cli", label: cli.email, active: true }];
  if (cli?.logged_in) return [{ id: "cli", label: "CLI", active: true }];
  if (key?.saved) return [{ id: "key", label: "Saved key", active: true }];
  if (key?.env) return [{ id: "env", label: "Environment", active: true }];
  return [];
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
}) {
  const [claudeList, setClaudeList] = useState<ClaudeAccountList | null>(null);
  const [open, setOpen] = useState(false);
  const grokUsage = useAccountUsage("xai").usage;
  const claudeUsage = useAccountUsage("anthropic").usage;
  const minimaxUsage = useAccountUsage("minimax").usage;
  const openaiUsage = useAccountUsage("openai").usage;
  const claudeLogins = useClaudeAccountUsages().usages;
  const claudeAccount = activeAccountLabel(claudeList);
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
      text="A saved key is used first, then the signed-in CLI. Manage opens the key and the login."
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
              claudeAccount={claudeAccount}
              onClaudeAccount={() => refreshClaudeAccounts()}
              onAccountsChange={onAccountsChange}
            />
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
  claudeAccount,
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
  claudeAccount: string | null;
  onClaudeAccount: (label: string | null) => void;
  onAccountsChange?: () => void;
}) {
  const canUpdate = cliCanUpdate(cli);
  const login = !cli
    ? "Checking…"
    : cli.logged_in
      ? cli.email
        ? maskEmail(cli.email, revealed)
        : "Signed in"
      : "Not signed in";
  return (
    <>
      {card.cli ? (
      <Group
        title="Connection"
        action={
          card.cli && canUpdate ? (
            <button
              type="button"
              disabled={updating}
              title={`Install ${cli?.update}`}
              onClick={onUpdate}
              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-ok/15 px-2 py-0.5 text-[11px] font-medium text-ok hover:bg-ok/25 disabled:opacity-60"
            >
              <Symbol name="arrow.up" className={`size-2.5 ${updating ? "animate-pulse" : ""}`} />
              {updating ? "Updating…" : cli?.update}
            </button>
          ) : null
        }
      >
        {card.cli ? (
          <>
        <Line
          label="CLI"
          value={cli ? (cli.installed ? cli.version || "Installed" : "Not found") : "Checking…"}
          tone={cli?.installed ? "ok" : cli ? "err" : "muted"}
        />
        <Line
          label="Path"
          value={cli?.installed && cli.path ? cli.path : "Not found"}
          mono
          tone={cli?.installed ? undefined : "muted"}
          title={cli?.path}
        />
        <Line
          label="Login"
          value={login}
          tone={cli?.logged_in ? "ok" : cli ? "err" : "muted"}
          title={cli?.email ?? login}
          action={
            cli?.email ? (
              <button
                type="button"
                aria-label={revealed ? "Hide email" : "Show email"}
                onClick={onToggleReveal}
                className="flex size-5 items-center justify-center rounded text-muted hover:bg-wash hover:text-ink"
              >
                <Symbol name={revealed ? "eye.slash" : "eye"} className="size-3.5" />
              </button>
            ) : null
          }
        />
          </>
        ) : null}
      </Group>
      ) : null}
      <Group
        title="Default key"
        text={
          card.id === "anthropic"
            ? "Used while Default is in use. It stays saved when you switch accounts."
            : "Used while a chat is on Default. It stays saved when that chat picks another account."
        }
      >
        <Block>
          <KeyField
            value={draft}
            onChange={onDraft}
            placeholder={status?.saved ? "Key saved — paste to replace" : card.placeholder}
            status={status}
            envName={card.envName}
            instead={card.id === "anthropic" ? claudeAccount : null}
            saving={saving}
            onClear={onClear}
            onSave={onSave}
          />
        </Block>
      </Group>
      {card.id === "anthropic" ? (
        <ClaudeAccounts
          savedKey={Boolean(status?.saved)}
          connectionEmail={cli?.logged_in ? cli.email : null}
          revealed={revealed}
          onActiveLabel={onClaudeAccount}
          onChange={onAccountsChange}
        />
      ) : (
        <ProviderAccounts
          provider={card.id}
          placeholder={card.placeholder}
          savedKey={Boolean(status?.saved)}
          onChange={onAccountsChange}
        />
      )}
    </>
  );
}

function KeyField({
  value,
  onChange,
  placeholder,
  status,
  envName,
  instead,
  saving,
  onSave,
  onClear,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  status: { saved: boolean; env: boolean } | null;
  envName: string;
  /** Set when chats are using a named account instead of this key. */
  instead?: string | null;
  saving: boolean;
  onSave: () => void;
  onClear: () => void;
}) {
  const note = instead
    ? status?.saved
      ? `Saved here. Chats are using ${instead}.`
      : `Chats are using ${instead}.`
    : status?.saved
      ? "Using the saved key."
      : status?.env
        ? `Using ${envName} from the environment.`
        : "No key saved here.";
  const tone = instead || status?.saved || status?.env ? "text-ok" : "text-muted";
  return (
    <div className="grid gap-2">
      <input
        type="password"
        value={value}
        autoComplete="off"
        aria-label="API key"
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        className={fieldClass}
      />
      <div className="flex items-center justify-between gap-2">
        <p className={`m-0 flex items-center gap-1.5 text-[12px] ${tone}`}>
          <Symbol name={status?.saved || status?.env ? "lock.fill" : "lock"} className="size-3" />
          {note}
        </p>
        <div className="flex shrink-0 gap-2">
          {status?.saved ? (
            <Button size="sm" disabled={saving} onClick={onClear}>
              Clear
            </Button>
          ) : null}
          <Button size="sm" variant="primary" disabled={saving || !value.trim()} onClick={onSave}>
            {saving ? "Saving…" : "Save"}
          </Button>
        </div>
      </div>
    </div>
  );
}
