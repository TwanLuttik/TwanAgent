import { useEffect, useRef, useState } from "react";
import * as api from "../../lib/tauri";
import type { AgentServer } from "../../lib/tauri";
import { Symbol } from "../Symbol";
import { menuItemClass } from "../ui/styles";
import { PopChoice, PopMenu } from "./PopMenu";

const LOCAL = "";

/** Where an empty local chat will run. Sits under the composer, on the right. */
export function ServerSelect({
  value,
  onChange,
}: {
  value: string;
  onChange: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [servers, setServers] = useState<AgentServer[]>([]);
  const [online, setOnline] = useState<Record<string, boolean | null>>({});
  const button = useRef<HTMLButtonElement>(null);
  const picked = servers.find((row) => row.id === value) ?? null;
  const pickedUp = picked ? online[picked.id] : null;

  useEffect(() => {
    let gone = false;
    void api
      .listAgentServers()
      .then((rows) => {
        if (gone) return;
        const paired = rows.filter((row) => row.paired);
        setServers(paired);
        for (const row of paired) {
          void api
            .agentServerOnline(row.id)
            .then((up) => {
              if (!gone) setOnline((current) => ({ ...current, [row.id]: up }));
            })
            .catch(() => {
              if (!gone) setOnline((current) => ({ ...current, [row.id]: false }));
            });
        }
      })
      .catch(() => {
        if (!gone) setServers([]);
      });
    return () => {
      gone = true;
    };
  }, []);

  return (
    <>
      <button
        ref={button}
        type="button"
        aria-expanded={open}
        aria-label="Run on"
        title={picked ? `Run this chat on ${picked.name}` : "Run this chat on this Mac"}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setOpen((next) => !next)}
        className={`flex h-6 max-w-[12rem] shrink-0 items-center gap-1.5 rounded-full px-2 text-[11px] transition-colors duration-150 hover:bg-wash motion-reduce:transition-none ${
          open ? "bg-wash text-ink" : "text-muted hover:text-ink"
        }`}
      >
        <Symbol name={picked ? "server.rack" : "desktopcomputer"} className="size-3 shrink-0" />
        <span className="min-w-0 truncate text-left">{picked?.name || "This Mac"}</span>
        {picked ? <ReachDot online={pickedUp} /> : <span className="size-1.5 shrink-0 rounded-full bg-ok" aria-hidden />}
        <Symbol name="chevron.down" className="size-2.5 shrink-0 opacity-70" />
      </button>
      <PopMenu
        open={open}
        anchor={button}
        label="Run on"
        align="end"
        width={240}
        placement="below"
        onClose={() => setOpen(false)}
      >
        <PopChoice
          label="This Mac"
          icon="desktopcomputer"
          selected={value === LOCAL}
          onPick={() => {
            onChange(LOCAL);
            setOpen(false);
          }}
        />
        {servers.map((row) => (
          <ServerChoice
            key={row.id}
            name={row.name}
            online={online[row.id] ?? null}
            selected={value === row.id}
            onPick={() => {
              onChange(row.id);
              setOpen(false);
            }}
          />
        ))}
        {servers.length === 0 ? <p className="px-2 py-1.5 text-[11px] text-muted">No paired servers</p> : null}
      </PopMenu>
    </>
  );
}

function ServerChoice({
  name,
  online,
  selected,
  onPick,
}: {
  name: string;
  online: boolean | null;
  selected: boolean;
  onPick: () => void;
}) {
  const up = online === true;
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={selected}
      aria-disabled={!up}
      disabled={!up}
      title={reachTitle(online)}
      onClick={() => {
        if (up) onPick();
      }}
      className={`${menuItemClass} h-auto py-1.5 ${selected ? "bg-select font-medium" : ""}`}
    >
      <Symbol name="server.rack" className="size-3.5 shrink-0 text-muted" />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="min-w-0 truncate text-[12px]">{name}</span>
          <ReachDot online={online} />
        </span>
        <span className="mt-0.5 block text-[11px] leading-snug font-normal text-muted">{reachTitle(online)}</span>
      </span>
      <Symbol
        name="checkmark"
        className={`size-3 shrink-0 text-accent transition-opacity duration-150 ${selected ? "opacity-100" : "opacity-0"}`}
      />
    </button>
  );
}

function ReachDot({ online }: { online: boolean | null }) {
  return (
    <span
      className={`size-1.5 shrink-0 rounded-full ${online == null ? "animate-pulse bg-muted" : online ? "bg-ok" : "bg-err"}`}
      title={reachTitle(online)}
    />
  );
}

function reachTitle(online: boolean | null): string {
  if (online == null) return "Checking";
  return online ? "Online" : "Offline";
}
