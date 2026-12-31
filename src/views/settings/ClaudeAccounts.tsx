import { useEffect, useState } from "react";
import { Button } from "../../components/Button";
import { Symbol } from "../../components/Symbol";
import { Dialog, DialogDescription, DialogFooter, DialogTitle } from "../../components/ui/dialog";
import { Field, Input } from "../../components/ui/field";
import {
  accountKindLabel,
  accountTail,
  DEFAULT_CLAUDE_ACCOUNT,
  type ClaudeAccount,
  type ClaudeAccountList,
} from "../../lib/claude-accounts";
import { cliSignedIn } from "../../lib/provider-overview";
import * as api from "../../lib/tauri";
import { useApp } from "../../state/app-state";
import { AccountRow, UseAccountButton, type AccountUsageLookup } from "./AccountRow";
import { claudeCliNote, ClaudeInstallRow, ClaudeKeyNote } from "./ClaudeSetupNote";
import { CliAccount, type DetectedCli } from "./CliAccount";
import { Group } from "./SettingsChrome";
import { RowAction } from "./SettingsList";
import { SavedKeyAccount } from "./SavedKeyAccount";

/** Extra Claude logins. A detected CLI and a saved key are accounts in the list. */
export function ClaudeAccounts({
  cli = null,
  revealed = false,
  onToggleReveal,
  updating = false,
  onUpdate,
  savedKey = false,
  envKey = false,
  envName = "",
  placeholder = "sk-ant-…",
  draft = "",
  onDraft,
  saving = false,
  onSave,
  onClear,
  usageFor,
  onChange,
}: {
  cli?: DetectedCli | null;
  revealed?: boolean;
  onToggleReveal?: () => void;
  updating?: boolean;
  onUpdate?: () => void;
  savedKey?: boolean;
  envKey?: boolean;
  envName?: string;
  placeholder?: string;
  draft?: string;
  onDraft?: (value: string) => void;
  saving?: boolean;
  onSave?: () => void;
  onClear?: () => void;
  usageFor?: AccountUsageLookup;
  onChange?: () => void;
}) {
  const { setFlash } = useApp();
  const [list, setList] = useState<ClaudeAccountList | null>(null);
  const [busy, setBusy] = useState("");
  const [dialog, setDialog] = useState<AccountDraft | null>(null);

  function apply(next: ClaudeAccountList, note: string) {
    setList(next);
    setFlash({ kind: "ok", text: note });
    onChange?.();
  }

  useEffect(() => {
    let gone = false;
    void api
      .claudeAccounts()
      .then((next) => {
        if (!gone) setList(next);
      })
      .catch((err) => {
        if (!gone) setFlash({ kind: "err", text: String(err) });
      });
    return () => {
      gone = true;
    };
  }, [setFlash]);

  async function run(id: string, work: () => Promise<ClaudeAccountList>, note: string) {
    setBusy(id);
    try {
      apply(await work(), note);
      setDialog(null);
    } catch (err) {
      setFlash({ kind: "err", text: String(err) });
    } finally {
      setBusy("");
    }
  }

  const active = list?.active ?? DEFAULT_CLAUDE_ACCOUNT;
  const onDefault = active === DEFAULT_CLAUDE_ACCOUNT;
  const hasKey = savedKey || envKey;
  const cliReady = cliSignedIn(cli);
  const hasDefault = hasKey || cliReady;
  const offer = !hasDefault && onDefault;
  const several = (hasKey ? 1 : 0) + (cliReady ? 1 : 0) + (list?.accounts.length ?? 0) > 1;
  const useDefault = onDefault
    ? undefined
    : () =>
        void run(
          DEFAULT_CLAUDE_ACCOUNT,
          () => api.claudeAccountUse(DEFAULT_CLAUDE_ACCOUNT),
          hasKey ? "Claude chats use the default key." : "Claude chats use the CLI login.",
        );
  const cliRow =
    offer && cli && !cli.installed ? (
      <ClaudeInstallRow onConnected={onChange} />
    ) : (
      <CliAccount
        cli={cli}
        name="Claude CLI"
        note={claudeCliNote(cli, offer, hasKey, onChange)}
        revealed={revealed}
        onToggleReveal={onToggleReveal}
        updating={updating}
        onUpdate={onUpdate}
        active={several && onDefault && cliReady && !hasKey}
        busy={busy === DEFAULT_CLAUDE_ACCOUNT}
        usage={usageFor?.(DEFAULT_CLAUDE_ACCOUNT)}
        onUse={cliReady && !hasKey ? useDefault : undefined}
      />
    );
  return (
    <Group
      title="Accounts"
      text="Choose the default for new chats. Any chat can switch from the model menu."
      action={
        <Button
          size="sm"
          variant={hasDefault || !onDefault ? "primary" : "default"}
          onClick={() => setDialog({ nickname: "", token: "", useNow: !hasDefault && onDefault })}
        >
          <Symbol name="plus" className="size-3" />
          Add account
        </Button>
      }
    >
      {offer ? cliRow : null}
      {onDraft && onSave && onClear ? (
        <SavedKeyAccount
          saved={savedKey}
          env={envKey}
          envName={envName}
          placeholder={placeholder}
          draft={draft}
          onDraft={onDraft}
          saving={saving}
          onSave={onSave}
          onClear={onClear}
          offer={offer}
          offerDetail="An Anthropic API key from the Claude Console."
          offerNote={<ClaudeKeyNote />}
          active={several && onDefault}
          busy={busy === DEFAULT_CLAUDE_ACCOUNT}
          usage={usageFor?.(savedKey ? "key" : "env")}
          onUse={useDefault}
        />
      ) : null}
      {offer ? null : cliRow}
      {list == null ? <p className="m-0 px-3.5 py-2.5 text-[12px] text-muted">Checking accounts…</p> : null}
      {list?.accounts.map((account) => (
        <AccountRow
          key={account.id}
          kind="named"
          title={account.label}
          detail={`${accountKindLabel(account.kind)} · ${accountTail(account.tail)}`}
          active={several && account.active}
          usage={usageFor?.(account.id)}
          actions={
            <>
              {account.active ? null : (
                <UseAccountButton
                  busy={busy === account.id}
                  onUse={() => void run(account.id, () => api.claudeAccountUse(account.id), `Claude chats use ${account.label}.`)}
                />
              )}
              <RowAction
                icon="pencil"
                label={`Edit ${account.label}`}
                onClick={() =>
                  setDialog({
                    id: account.id,
                    nickname: account.label,
                    token: "",
                    useNow: account.active,
                    account,
                  })
                }
              />
            </>
          }
        />
      ))}
      {dialog ? (
        <AccountDialog
          draft={dialog}
          busy={busy === "save" || busy === dialog.id}
          onClose={() => {
            if (busy === "") setDialog(null);
          }}
          onSave={(nickname, token, useNow) => {
            const id = dialog.id;
            void run(
              id ?? "save",
              () => api.claudeAccountSave({ id, label: nickname, token, useNow }),
              id ? `Saved ${nickname}.` : useNow ? `Claude chats use ${nickname}.` : `Added ${nickname}.`,
            );
          }}
          onRemove={
            dialog.id
              ? () =>
                  void run(dialog.id!, () => api.claudeAccountRemove(dialog.id!), `Removed ${dialog.nickname}.`)
              : undefined
          }
        />
      ) : null}
    </Group>
  );
}

type AccountDraft = {
  id?: string;
  nickname: string;
  token: string;
  useNow: boolean;
  account?: ClaudeAccount;
};

function AccountDialog({
  draft,
  busy,
  onClose,
  onSave,
  onRemove,
}: {
  draft: AccountDraft;
  busy: boolean;
  onClose: () => void;
  onSave: (nickname: string, token: string, useNow: boolean) => void;
  onRemove?: () => void;
}) {
  const editing = Boolean(draft.id);
  const [step, setStep] = useState<"form" | "remove">("form");
  const [nickname, setNickname] = useState(draft.nickname);
  const [token, setToken] = useState(draft.token);
  const [useNow, setUseNow] = useState(draft.useNow);
  const ready = nickname.trim() !== "" && (editing || token.trim() !== "");
  return (
    <Dialog label={editing ? "Edit Claude account" : "Add Claude account"} onClose={onClose} width="sm">
      {step === "remove" ? (
        <>
          <DialogTitle>Remove {draft.nickname}?</DialogTitle>
          <DialogDescription>The token is deleted from this app.</DialogDescription>
          <DialogFooter>
            <Button size="sm" disabled={busy} onClick={() => setStep("form")}>
              Back
            </Button>
            <Button size="sm" variant="danger" disabled={busy} onClick={onRemove}>
              {busy ? "Removing…" : "Remove"}
            </Button>
          </DialogFooter>
        </>
      ) : (
        <>
          <DialogTitle>{editing ? "Edit account" : "Add account"}</DialogTitle>
          <DialogDescription>
            {editing
              ? "The nickname is what the list shows. Leave the token blank to keep the saved one."
              : "Give this token a nickname, then paste the key or session token."}
          </DialogDescription>
          <div className="mt-4 grid gap-3">
            <Field label="Nickname">
              <Input
                value={nickname}
                autoFocus
                autoComplete="off"
                placeholder="Work"
                aria-label="Nickname"
                onChange={(event) => setNickname(event.target.value)}
              />
            </Field>
            <Field label={editing ? "New token" : "Token"} hint={editing ? undefined : "An sk-ant- key, or a session token."}>
              <Input
                type="password"
                value={token}
                autoComplete="off"
                placeholder={editing ? "Leave blank to keep this token" : "sk-ant-…"}
                aria-label="Token"
                onChange={(event) => setToken(event.target.value)}
              />
            </Field>
            {editing ? null : (
              <label className="flex items-center gap-2 text-[12px] text-muted">
                <input type="checkbox" checked={useNow} onChange={(event) => setUseNow(event.target.checked)} />
                Use for Claude chats
              </label>
            )}
          </div>
          <DialogFooter>
            {onRemove ? (
              <Button size="sm" variant="danger" className="mr-auto" disabled={busy} onClick={() => setStep("remove")}>
                Remove
              </Button>
            ) : null}
            <Button size="sm" disabled={busy} onClick={onClose}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" disabled={busy || !ready} onClick={() => onSave(nickname.trim(), token, useNow)}>
              {busy ? "Saving…" : editing ? "Save" : "Add"}
            </Button>
          </DialogFooter>
        </>
      )}
    </Dialog>
  );
}
