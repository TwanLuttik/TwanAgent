import { useEffect, useState } from "react";
import { Button } from "../../components/Button";
import { Symbol } from "../../components/Symbol";
import { IconButton } from "../../components/ui/button";
import { Dialog, DialogDescription, DialogTitle } from "../../components/ui/dialog";
import { useProviderAccounts } from "../../hooks/useProviderAccounts";
import {
  cliUpdate,
  offlineHint,
  providerOverview,
  usageView,
  type DetectedCli,
  type ProviderKey,
  type ProviderOverview,
} from "../../lib/provider-overview";
import { subscribeProviderSetup, takeProviderSetup } from "../../lib/provider-setup";
import * as api from "../../lib/tauri";
import type { AccountUsageLookup } from "./AccountRow";
import { CustomModels } from "./CustomModels";
import { ClaudeAccounts } from "./ClaudeAccounts";
import { ProviderAccounts } from "./ProviderAccounts";
import { ProviderOverviewCard, ProviderTile } from "./ProviderOverview";
import { Group, Page } from "./SettingsChrome";
import { Tag } from "./SettingsList";

export type ProviderCardId = "xai" | "anthropic" | "minimax" | "openai" | "deepseek";

export type ProviderCard = {
  id: ProviderCardId;
  /** Absent for a key-only provider. Those cards must not show a CLI row. */
  cli?: "grokCli" | "claudeCli" | "minimaxCli";
  /** The command that signs the CLI in. */
  login?: string;
  title: string;
  text: string;
  logo: string;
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
    login: "grok login",
    title: "Grok",
    text: "xAI models",
    logo: "logo.grok",
    keyName: "xAI",
    envName: "XAI_API_KEY",
    placeholder: "xai-…",
    save: api.setKey,
    clear: api.clearKey,
  },
  {
    id: "anthropic",
    cli: "claudeCli",
    login: "claude auth login",
    title: "Claude",
    text: "Claude Code login or API key",
    logo: "logo.claude",
    keyName: "Anthropic",
    envName: "ANTHROPIC_API_KEY",
    placeholder: "sk-ant-…",
    save: api.setAnthropicKey,
    clear: api.clearAnthropicKey,
  },
  {
    id: "minimax",
    cli: "minimaxCli",
    login: "mmx auth login",
    title: "MiniMax",
    text: "CLI login or API key",
    logo: "logo.minimax",
    keyName: "MiniMax",
    envName: "MINIMAX_API_KEY",
    placeholder: "sk-…",
    save: api.setMinimaxKey,
    clear: api.clearMinimaxKey,
  },
  {
    id: "openai",
    title: "OpenAI",
    text: "Connects with an API key",
    logo: "logo.openai",
    keyName: "OpenAI",
    envName: "OPENAI_API_KEY",
    placeholder: "sk-…",
    save: api.setOpenAiKey,
    clear: api.clearOpenAiKey,
  },
  {
    id: "deepseek",
    title: "DeepSeek",
    text: "Connects with an API key",
    logo: "logo.deepseek",
    keyName: "DeepSeek",
    envName: "DEEPSEEK_API_KEY",
    placeholder: "sk-…",
    save: api.setDeepSeekKey,
    clear: api.clearDeepSeekKey,
  },
];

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
  statusFor: (card: ProviderCard) => ProviderKey | null;
  cliFor: (card: ProviderCard) => DetectedCli | null;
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
  const [open, setOpen] = useState(false);
  const logins = useProviderAccounts();
  useEffect(() => {
    const take = () => {
      const id = takeProviderSetup();
      if (!id) return;
      onSelect(id);
      setOpen(true);
    };
    take();
    return subscribeProviderSetup(take);
  }, [onSelect]);
  const rows = cards.map((card) => ({
    card,
    cli: cliFor(card),
    overview: providerOverview({
      provider: card.id,
      hasCli: Boolean(card.cli),
      cli: cliFor(card),
      key: statusFor(card),
      envName: card.envName,
      claude: logins.claude,
      named: logins.named[card.id],
      usage: logins.usage[card.id] ?? null,
      claudeUsage: logins.claudeUsage,
    }),
  }));
  const selected = rows.find((row) => row.card.id === selectedId) ?? rows[0];
  // Rows still being checked stay on top, so the usual ones do not jump between groups.
  const connected = rows.filter((row) => row.overview.state !== "offline");
  const offline = rows.filter((row) => row.overview.state === "offline");
  const ready = rows.filter((row) => row.overview.state === "connected").length;
  const due = rows.filter((row) => row.card.cli && cliUpdate(row.cli)).length;
  const updatingAll = updatingId === "all";

  function render({ card, cli, overview }: (typeof rows)[number]) {
    return (
      <ProviderOverviewCard
        key={card.id}
        id={card.id}
        title={card.title}
        logo={card.logo}
        cli={cli}
        overview={overview}
        hint={offlineHint(card.id, card.title, cli, card.login ?? "", overview.accounts.filter((row) => row.kind === "named").length)}
        loadingUsage={Boolean(logins.loading[card.id])}
        nowMs={logins.nowMs}
        updating={updatingId === card.id || updatingAll}
        updateLocked={updatingId != null}
        onUpdate={() => onUpdate(card)}
        onOpen={() => {
          onSelect(card.id);
          setOpen(true);
        }}
      />
    );
  }

  const usageFor = (id: ProviderCardId, overview: ProviderOverview): AccountUsageLookup => (accountId) => ({
    provider: id,
    view: usageView(id, overview.accounts.find((row) => row.id === accountId)?.usage, logins.nowMs),
  });

  return (
    <Page
      title="Providers"
      text="The accounts your chats run on, and how much of each plan is used."
      action={
        due > 1 || updatingAll ? (
          <Button size="sm" disabled={updatingId != null} onClick={onUpdateAll}>
            <Symbol name="arrow.up" className="size-3" />
            {updatingAll ? "Updating…" : `Update ${due} CLIs`}
          </Button>
        ) : undefined
      }
    >
      {connected.length > 0 ? (
        <Group title="Connected" note={ready ? `${ready} of ${rows.length}` : undefined}>
          <ul className="m-0 grid list-none grid-cols-[minmax(0,1fr)] gap-2 p-0">{connected.map(render)}</ul>
        </Group>
      ) : null}
      {offline.length > 0 ? (
        <Group title="Not connected">
          <ul className="m-0 grid list-none grid-cols-[minmax(0,1fr)] p-0">{offline.map(render)}</ul>
        </Group>
      ) : null}
      {open && selected ? (
        <Dialog
          label={`Manage ${selected.card.title}`}
          onClose={() => setOpen(false)}
          width="lg"
          className="max-h-[min(720px,calc(100%-3rem))] overflow-y-auto p-6"
        >
          <div className="mb-6 flex items-center gap-3">
            <ProviderTile id={selected.card.id} logo={selected.card.logo} large />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <DialogTitle>{selected.card.title}</DialogTitle>
                {selected.overview.state === "connected" ? <Tag tone="ok">Connected</Tag> : null}
                {selected.overview.state === "offline" ? <Tag>Not connected</Tag> : null}
              </div>
              <DialogDescription>{selected.card.text}</DialogDescription>
            </div>
            <IconButton tone="flat" label="Close" className="-mt-1 -mr-1.5 self-start" onClick={() => setOpen(false)}>
              <Symbol name="xmark" className="size-3" />
            </IconButton>
          </div>
          <div className="grid grid-cols-[minmax(0,1fr)] gap-6">
            <ProviderDetail
              card={selected.card}
              cli={selected.cli}
              status={statusFor(selected.card)}
              usageFor={usageFor(selected.card.id, selected.overview)}
              draft={draftFor(selected.card)}
              onDraft={(value) => onDraft(selected.card, value)}
              saving={savingId === selected.card.id}
              updating={updatingId === selected.card.id || updatingAll}
              revealed={revealed}
              onToggleReveal={onToggleReveal}
              onUpdate={() => onUpdate(selected.card)}
              onClear={() => onClear(selected.card)}
              onSave={() => onSave(selected.card)}
              onAccountsChange={() => {
                logins.changed(selected.card.id);
                onAccountsChange?.();
              }}
            />
            <CustomModels key={selected.card.id} provider={selected.card.id} title={selected.card.title} onChange={onModelsChange} />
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
  usageFor,
  draft,
  onDraft,
  saving,
  updating,
  revealed,
  onToggleReveal,
  onUpdate,
  onClear,
  onSave,
  onAccountsChange,
}: {
  card: ProviderCard;
  cli: DetectedCli | null;
  status: ProviderKey | null;
  usageFor: AccountUsageLookup;
  draft: string;
  onDraft: (value: string) => void;
  saving: boolean;
  updating: boolean;
  revealed: boolean;
  onToggleReveal: () => void;
  onUpdate: () => void;
  onClear: () => void;
  onSave: () => void;
  onAccountsChange?: () => void;
}) {
  const shared = {
    loginCommand: card.login,
    usageFor,
    revealed,
    onToggleReveal,
    updating,
    onUpdate,
    savedKey: Boolean(status?.saved),
    envKey: Boolean(status?.env) && !status?.saved,
    envName: card.envName,
    placeholder: card.placeholder,
    draft,
    onDraft,
    saving,
    onSave,
    onClear,
    onChange: onAccountsChange,
  };
  return card.id === "anthropic" ? (
    <ClaudeAccounts {...shared} cli={cli} />
  ) : (
    <ProviderAccounts {...shared} provider={card.id} title={card.title} cli={card.cli ? cli : null} />
  );
}
