import { useEffect, useState, type FormEvent } from "react";
import * as api from "../../lib/tauri";
import { Button, Input } from "../ui";
import { Item, Tile } from "./ServerChrome";

/** The GitHub token a Windows server gives git and gh. It can be replaced but not read back. */
export function GithubTokenRow({ serverId, online }: { serverId: string; online: boolean }) {
  const [saved, setSaved] = useState<boolean | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!online) return;
    let gone = false;
    setError("");
    api
      .serverGithubToken(serverId)
      .then((set) => !gone && setSaved(set))
      .catch((err) => !gone && setError(String(err)));
    return () => {
      gone = true;
    };
  }, [serverId, online]);

  async function change(token: string) {
    setBusy(true);
    setError("");
    try {
      setSaved(await api.serverGithubToken(serverId, token));
      setDraft("");
      setEditing(false);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (draft.trim() && !busy) void change(draft.trim());
  }

  const detail = !online
    ? "Unavailable while offline"
    : error
      ? <span className="text-err">{error}</span>
      : saved == null
        ? "Checking…"
        : saved
          ? <span className="text-ok">Saved on this server</span>
          : "Lets git and gh reach private repositories from this server.";

  return (
    <div>
      <Item icon={<Tile icon="key" />} title="GitHub token" detail={detail}>
        {online && saved != null && !editing ? (
          <>
            {saved ? (
              <Button size="sm" className="shrink-0" disabled={busy} onClick={() => void change("")}>
                Remove
              </Button>
            ) : null}
            <Button size="sm" className="shrink-0" disabled={busy} onClick={() => setEditing(true)}>
              {saved ? "Replace" : "Add"}
            </Button>
          </>
        ) : null}
      </Item>
      {online && editing ? (
        <form className="flex items-center gap-2 pr-3.5 pb-3 pl-[58px]" onSubmit={submit}>
          <Input
            type="password"
            autoFocus
            autoComplete="off"
            spellCheck={false}
            value={draft}
            placeholder="Personal access token"
            aria-label="GitHub token"
            className="min-w-0 flex-1"
            onChange={(event) => setDraft(event.target.value)}
          />
          <Button
            type="button"
            size="sm"
            disabled={busy}
            onClick={() => {
              setDraft("");
              setError("");
              setEditing(false);
            }}
          >
            Cancel
          </Button>
          <Button type="submit" size="sm" variant="primary" disabled={busy || !draft.trim()}>
            {busy ? "Saving…" : "Save"}
          </Button>
        </form>
      ) : null}
    </div>
  );
}
