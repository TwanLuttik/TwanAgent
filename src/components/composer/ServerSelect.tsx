import { useEffect, useRef, useState } from "react";
import * as api from "../../lib/tauri";
import type { AgentServer } from "../../lib/tauri";
import { Symbol } from "../Symbol";
import { filterPicker, PickerMenu, type PickerSection } from "./PickerMenu";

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

  const pick = (id: string) => () => {
    onChange(id);
    setOpen(false);
  };

  const sections: PickerSection[] = [
    {
      key: "local",
      label: "Local",
      items: [
        {
          key: "local",
          label: "This Mac",
          keywords: "local computer",
          icon: "desktopcomputer",
          current: value === LOCAL,
          onPick: pick(LOCAL),
        },
      ],
    },
    {
      key: "servers",
      label: "Servers",
      count: servers.length || undefined,
      items: servers.length
        ? servers.map((row) => {
            const up = online[row.id] ?? null;
            const where = row.host && row.host !== row.name ? row.host : "";
            return {
              key: `server:${row.id}`,
              label: row.name,
              keywords: `${row.host} ${row.user} server ${reachTitle(up)}`,
              title: [where, reachTitle(up)].filter(Boolean).join(" · "),
              icon: "server.rack",
              current: value === row.id,
              disabled: up !== true,
              meta: (
                <>
                  {reachTitle(up)}
                  <ReachDot online={up} />
                </>
              ),
              onPick: pick(row.id),
            };
          })
        : [{ key: "none", label: "No paired servers", keywords: "", icon: "server.rack", disabled: true, action: true, onPick: () => undefined }],
    },
  ];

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
      {open ? (
        <PickerMenu
          anchor={button}
          label="Run on"
          placeholder="Search machines"
          empty={(query) => `No machines match “${query}”`}
          align="right"
          width={280}
          sections={(query) => filterPicker(sections, query)}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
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
