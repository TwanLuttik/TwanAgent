import { useEffect, useState } from "react";
import { Button } from "../../components/Button";
import { Symbol } from "../../components/Symbol";
import { Dialog, DialogDescription, DialogFooter, DialogTitle } from "../../components/ui/dialog";
import { Field, Input } from "../../components/ui/field";
import { accountKindLabel, accountTail } from "../../lib/claude-accounts";
import type { ProviderAccount, ProviderAccountList } from "../../lib/provider-accounts";
import type { ProviderId } from "../../lib/provider";
import * as api from "../../lib/tauri";
import { useApp } from "../../state/app-state";
import { AccountRow, type AccountUsageLookup } from "./AccountRow";
import { CliAccount, type DetectedCli } from "./CliAccount";
import { Group } from "./SettingsChrome";
import { RowAction } from "./SettingsList";
import { SavedKeyAccount } from "./SavedKeyAccount";

/** Extra logins for one provider. A detected CLI and a saved key are accounts in the list. */
export function ProviderAccounts({
  provider,
  title,
  placeholder,
  cli = null,
  revealed = false,
  onToggleReveal,
  updating = false,
  onUpdate,
  savedKey,
  envKey = false,
  envName,
  draft,
  onDraft,
  saving = false,
  onSave,
  onClear,
  loginCommand,
  usageFor,
  onChange,
}: {
  provider: Exclude<ProviderId, "anthropic">;
  title: string;
  placeholder: string;
  cli?: DetectedCli | null;
  revealed?: boolean;
  onToggleReveal?: () => void;
  updating?: boolean;
  onUpdate?: () => void;
  savedKey: boolean;
  envKey?: boolean;
  envName: string;
  draft: string;
  onDraft: (value: string) => void;
  saving?: boolean;
  onSave: () => void;
  onClear: () => void;
  loginCommand?: string;
  usageFor?: AccountUsageLookup;
  onChange?: () => void;
}) {
  const { setFlash } = useApp();
  const [list, setList] = useState<ProviderAccountList | null>(null);
  const [busy, setBusy] = useState("");
  const [dialog, setDialog] = useState<AccountDraft | null>(null);

  function apply(next: ProviderAccountList, note: string) {
    setList(next);
    setFlash({ kind: "ok", text: note });
    onChange?.();
  }

  useEffect(() => {
    let gone = false;
    void api
      .providerAccounts(provider)
      .then((next) => {
        if (!gone) setList(next);
      })
      .catch((err) => {
        if (!gone) setFlash({ kind: "err", text: String(err) });
      });
    return () => {
      gone = true;
    };
  }, [provider, setFlash]);

  async function run(id: string, work: () => Promise<ProviderAccountList>, note: string) {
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

  const hasKey = savedKey || envKey;
  const cliReady = Boolean(cli?.installed && cli.logged_in);
  const hasDefault = hasKey || cliReady;
  const several = (hasKey ? 1 : 0) + (cliReady ? 1 : 0) + (list?.accounts.length ?? 0) > 1;
  return (
    <Group
      title="Accounts"
      text={hasDefault ? "Add another key to pick it per chat from the model menu." : `Connect ${title} to use its models.`}
      action={
        hasDefault ? (
          <Button size="sm" variant="primary" onClick={() => setDialog({ nickname: "", token: "" })}>
            <Symbol name="plus" className="size-3" />
            Add account
          </Button>
        ) : undefined
      }
    >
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
        offer={!hasDefault}
        active={several}
        usage={usageFor?.(savedKey ? "key" : "env")}
      />
      <CliAccount
        cli={cli}
        name={`${title} CLI`}
        loginCommand={loginCommand}
        revealed={revealed}
        onToggleReveal={onToggleReveal}
        updating={updating}
        onUpdate={onUpdate}
        active={several && cliReady && !hasKey}
        usage={usageFor?.("cli")}
      />
      {list == null ? <p className="m-0 px-3.5 py-2.5 text-[12px] text-muted">Checking accounts…</p> : null}
      {list?.accounts.map((account) => (
        <AccountRow
          key={account.id}
          kind="named"
          title={account.label}
          detail={`${accountKindLabel(account.kind)} · ${accountTail(account.tail)}`}
          actions={
            <RowAction
              icon="pencil"
              label={`Edit ${account.label}`}
              onClick={() =>
                setDialog({
                  id: account.id,
                  nickname: account.label,
                  token: "",
                  account,
                })
              }
            />
          }
        />
      ))}
      {dialog ? (
        <AccountDialog
          provider={provider}
          draft={dialog}
          placeholder={placeholder}
          busy={busy === "save" || busy === dialog.id}
          onClose={() => {
            if (busy === "") setDialog(null);
          }}
          onSave={(nickname, token) => {
            const id = dialog.id;
            void run(
              id ?? "save",
              () => api.providerAccountSave({ provider, id, label: nickname, token }),
              id ? `Saved ${nickname}.` : `Added ${nickname}.`,
            );
          }}
          onRemove={
            dialog.id
              ? () =>
                  void run(
                    dialog.id!,
                    () => api.providerAccountRemove(provider, dialog.id!),
                    `Removed ${dialog.nickname}.`,
                  )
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
  account?: ProviderAccount;
};

function AccountDialog({
  provider,
  draft,
  placeholder,
  busy,
  onClose,
  onSave,
  onRemove,
}: {
  provider: string;
  draft: AccountDraft;
  placeholder: string;
  busy: boolean;
  onClose: () => void;
  onSave: (nickname: string, token: string) => void;
  onRemove?: () => void;
}) {
  const editing = Boolean(draft.id);
  const [step, setStep] = useState<"form" | "remove">("form");
  const [nickname, setNickname] = useState(draft.nickname);
  const [token, setToken] = useState(draft.token);
  const ready = nickname.trim() !== "" && (editing || token.trim() !== "");
  return (
    <Dialog label={editing ? `Edit ${provider} account` : `Add ${provider} account`} onClose={onClose} width="sm">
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
              : "Give this key a nickname. A chat picks it from the model menu."}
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
            <Field label={editing ? "New token" : "Token"}>
              <Input
                type="password"
                value={token}
                autoComplete="off"
                placeholder={editing ? "Leave blank to keep this token" : placeholder}
                aria-label="Token"
                onChange={(event) => setToken(event.target.value)}
              />
            </Field>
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
            <Button size="sm" variant="primary" disabled={busy || !ready} onClick={() => onSave(nickname.trim(), token)}>
              {busy ? "Saving…" : editing ? "Save" : "Add"}
            </Button>
          </DialogFooter>
        </>
      )}
    </Dialog>
  );
}
