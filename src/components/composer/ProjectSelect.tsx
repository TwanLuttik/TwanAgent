import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { motion } from "motion/react";
import { projectMenuRows, type ProjectGroupRow } from "../../lib/all-projects";
import {
  folderName,
  isExistingProjectName,
  looksLikeGitUrl,
  projectKey,
  repoNameFromUrl,
  sanitizeProjectName,
  type ProjectRow,
} from "../../lib/core";
import * as api from "../../lib/tauri";
import type { AgentServer } from "../../lib/tauri";
import { Symbol } from "../Symbol";
import { Button } from "../ui/button";
import { menuSurfaceClass } from "../ui/styles";
import { menuFixedStyle, MODEL_MENU_EASE, readMenuAnchor, sameMenuAnchor, scrollMenuRow, type MenuAnchor } from "./menuEase";

const LOCAL = "local";
type CreateKind = "local" | "server" | "clone";

export function ProjectSelect({
  workspace,
  projects,
  groups = [],
  onOpen,
}: {
  workspace: string;
  projects: ProjectRow[];
  groups?: ProjectGroupRow[];
  onOpen: (path: string) => void;
  /** Kept so older callers can still pass it. Creating a project happens in this menu. */
  onNew?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const [creating, setCreating] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [menuAbove, setMenuAbove] = useState(true);
  const needle = query.trim();
  const shown = projectMenuRows(projects, groups, query);
  const count = shown.length + 1;
  const cursorIndex = count === 0 ? 0 : Math.max(0, Math.min(cursor, count - 1));
  const current = projects.find((row) => projectKey(row.path) === projectKey(workspace));
  const label = current?.name || (workspace ? folderName(workspace) : "Project");
  const hereRemote = Boolean(current?.remote);

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const node = button.current;
      if (!node) return;
      const next = readMenuAnchor(node, 288);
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
    const focus = window.setTimeout(() => search.current?.focus({ preventScroll: true }), 0);
    return () => {
      window.clearTimeout(focus);
      document.removeEventListener("mousedown", onDoc);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const node = list.current;
    const row = node?.querySelector<HTMLElement>("[data-cursor='true']");
    if (node && row) scrollMenuRow(node, row);
  }, [open, cursorIndex]);

  function placeCursor(next: number) {
    const size = shown.length + 1;
    setCursor(((next % size) + size) % size);
  }

  function pick(index: number) {
    if (index >= shown.length) {
      setCreating(true);
      return;
    }
    const path = shown[index]?.row.path;
    setOpen(false);
    setCreating(false);
    if (path && projectKey(path) !== projectKey(workspace)) onOpen(path);
  }

  function created(path: string) {
    setOpen(false);
    setCreating(false);
    onOpen(path);
  }

  return (
    <div className="relative max-w-[38%]" ref={ref}>
      <button
        ref={button}
        type="button"
        title={workspace || "Project"}
        aria-expanded={open}
        aria-label="Project"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          setOpen((next) => {
            if (next) return false;
            setQuery("");
            setCreating(false);
            const rows = projectMenuRows(projects, groups, "");
            const index = rows.findIndex(({ row }) => projectKey(row.path) === projectKey(workspace));
            setCursor(index >= 0 ? index : 0);
            return true;
          });
        }}
        className={`flex w-full cursor-pointer items-center gap-1 rounded-md px-1.5 py-1 text-[11px] hover:bg-wash ${
          open ? "bg-wash text-ink" : "text-muted hover:text-ink"
        }`}
      >
        <Symbol name={hereRemote ? "server.rack" : "desktopcomputer"} className="size-3 shrink-0" />
        <span className="min-w-0 flex-1 truncate text-left">{label}</span>
        <Symbol name="chevron.down" className="size-2.5 shrink-0 opacity-70" />
      </button>
      {open && anchor
        ? createPortal(
          <motion.div
            ref={menuRef}
            role="menu"
            aria-label="Projects"
            initial={{ opacity: 0, y: menuAbove ? 6 : -6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.16, ease: MODEL_MENU_EASE }}
            style={menuFixedStyle(anchor, menuAbove, "right")}
            className={`z-[70] flex gap-2 ${menuAbove ? "origin-bottom items-end" : "origin-top items-start"}`}
          >
            {creating ? <NewProjectCard projects={projects} onCreated={created} /> : null}
            <div className={`flex h-72 w-[280px] flex-col overflow-hidden ${menuSurfaceClass}`}>
              <div className="flex shrink-0 items-center gap-2 border-b border-line/70 px-2.5">
                <Symbol name="magnifyingglass" className="size-3.5 shrink-0 text-white/45" />
                <input
                  ref={search}
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setCursor(0);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "ArrowDown") {
                      event.preventDefault();
                      placeCursor(cursorIndex + 1);
                    } else if (event.key === "ArrowUp") {
                      event.preventDefault();
                      placeCursor(cursorIndex - 1);
                    } else if (event.key === "Enter") {
                      event.preventDefault();
                      pick(cursorIndex);
                    } else if (event.key === "Escape" && query) {
                      event.preventDefault();
                      event.stopPropagation();
                      setQuery("");
                      setCursor(0);
                    }
                  }}
                  placeholder="Search projects"
                  aria-label="Search projects"
                  className="h-8 min-w-0 flex-1 border-0 bg-transparent text-[12px] text-white shadow-none outline-none placeholder:text-white/40"
                />
              </div>
              <div ref={list} className="min-h-0 flex-1 overflow-auto px-1 py-1">
                {shown.length ? (
                  shown.map(({ row, depth }, index) => {
                    const selected = projectKey(row.path) === projectKey(workspace);
                    const pointed = index === cursorIndex;
                    const child = depth > 0;
                    const where = row.server?.machineName || row.server?.host;
                    return (
                      <button
                        key={row.path}
                        type="button"
                        role="menuitemradio"
                        aria-checked={selected}
                        data-cursor={pointed ? "true" : undefined}
                        title={where ? `${where} · ${row.path}` : row.path}
                        onMouseEnter={() => setCursor(index)}
                        onClick={() => pick(index)}
                        className={`flex h-7 w-full cursor-pointer items-center gap-2 rounded-[6px] text-left text-[12px] text-white transition-colors duration-150 ${
                          child ? "pr-2 pl-6" : "px-2"
                        } ${selected ? "bg-select font-medium" : pointed ? "bg-wash" : "hover:bg-wash"}`}
                      >
                        <span className="min-w-0 flex-1 truncate">{row.name}</span>
                        {row.remote ? <Symbol name="server.rack" className="size-3.5 shrink-0 text-white/55" /> : null}
                        <Symbol
                          name="checkmark"
                          className={`size-3.5 shrink-0 text-white transition-opacity duration-150 ${selected ? "opacity-100" : "opacity-0"}`}
                        />
                      </button>
                    );
                  })
                ) : (
                  <p className="px-2 py-2 text-[12px] text-muted">{needle ? "No matching projects" : "No projects yet"}</p>
                )}
              </div>
              <div className="shrink-0 border-t border-line/70 p-1">
                <button
                  type="button"
                  role="menuitem"
                  data-cursor={cursorIndex === shown.length ? "true" : undefined}
                  onMouseEnter={() => setCursor(shown.length)}
                  onClick={() => pick(shown.length)}
                  className={`flex h-7 w-full cursor-pointer items-center gap-2 rounded-[6px] px-2 text-left text-[12px] text-white transition-colors duration-150 ${
                    creating || cursorIndex === shown.length ? "bg-select" : "hover:bg-wash"
                  }`}
                >
                  <Symbol name="plus" className="size-3.5 shrink-0 text-white" />
                  <span className="min-w-0 flex-1 truncate">New project</span>
                </button>
              </div>
            </div>
          </motion.div>,
          document.body,
        )
        : null}
    </div>
  );
}

function NewProjectCard({ projects, onCreated }: { projects: ProjectRow[]; onCreated: (path: string) => void }) {
  const [kind, setKind] = useState<CreateKind>("local");
  const [place, setPlace] = useState(LOCAL);
  const [placesOpen, setPlacesOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [servers, setServers] = useState<AgentServer[]>([]);
  const [online, setOnline] = useState<Record<string, boolean | null>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const server = servers.find((row) => row.id === place) ?? null;
  const placeName = server?.name || "This Mac";

  useEffect(() => {
    field.current?.focus({ preventScroll: true });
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

  function chooseKind(next: CreateKind) {
    setKind(next);
    setError(null);
    if (next === "local") setPlace(LOCAL);
    if (next === "server" && place === LOCAL) {
      const ready = servers.find((row) => online[row.id] === true) ?? servers[0];
      if (ready) setPlace(ready.id);
    }
    window.setTimeout(() => field.current?.focus({ preventScroll: true }), 0);
  }

  function choosePlace(id: string) {
    if (id !== LOCAL && online[id] !== true) return;
    setPlace(id);
    setPlacesOpen(false);
    setError(null);
    if (id === LOCAL && kind === "server") setKind("local");
    if (id !== LOCAL && kind === "local") setKind("server");
    window.setTimeout(() => field.current?.focus({ preventScroll: true }), 0);
  }

  async function submit() {
    if (busy) return;
    setError(null);
    try {
      if (kind === "clone") {
        const url = draft.trim();
        if (!looksLikeGitUrl(url)) {
          setError("Paste a GitHub URL.");
          return;
        }
        setBusy(true);
        if (server?.machine_id) {
          const name = repoNameFromUrl(url);
          if (!name) throw new Error("Could not read a folder name from that URL.");
          const home = await api.remoteHome(server.machine_id);
          onCreated(await api.cloneRemoteRepo(url, server.machine_id, `${home.replace(/\/$/, "")}/projects/${name}`));
          return;
        }
        onCreated(await api.cloneRepo(url));
        return;
      }
      const name = sanitizeProjectName(draft);
      if (!name) {
        setError("Type a project name.");
        return;
      }
      if (kind === "local" && isExistingProjectName(name, projects)) {
        setError(`${name} already exists.`);
        return;
      }
      setBusy(true);
      if (kind === "server") {
        if (!server?.machine_id) {
          setBusy(false);
          setError(servers.length ? "Choose a server that is online." : "Pair a server before creating a project there.");
          return;
        }
        const home = await api.remoteHome(server.machine_id);
        onCreated(await api.createRemoteProject(name, server.machine_id, `${home.replace(/\/$/, "")}/projects/${name}`));
        return;
      }
      onCreated(await api.createProject(name));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  const choices: { id: CreateKind; label: string; icon: string }[] = [
    { id: "local", label: "New local project", icon: "desktopcomputer" },
    { id: "server", label: "New server project", icon: "server.rack" },
    { id: "clone", label: "Clone from GitHub", icon: "square.and.arrow.down" },
  ];

  return (
    <div className={`flex w-[248px] flex-col overflow-hidden ${menuSurfaceClass}`}>
      <div className="px-3 pt-2.5 pb-0.5 text-[13px] font-medium text-white">New project</div>
      <div className="px-1.5 pt-1">
        <p className="px-1.5 pb-0.5 text-[11px] text-white/45">Location</p>
        <button
          type="button"
          aria-expanded={placesOpen}
          onClick={() => setPlacesOpen((current) => !current)}
          className="flex h-7 w-full cursor-pointer items-center gap-2 rounded-[6px] px-1.5 text-left text-[12px] text-white hover:bg-wash"
        >
          <Symbol name={server ? "server.rack" : "desktopcomputer"} className="size-3.5 shrink-0 text-white/70" />
          <span className="min-w-0 flex-1 truncate">{placeName}</span>
          <Symbol name="chevron.down" className="size-3 shrink-0 text-white/45" />
        </button>
        {placesOpen ? (
          <div className="mt-0.5 rounded-[6px] border border-line/70 p-0.5">
            <PlaceRow name="This Mac" icon="desktopcomputer" on={place === LOCAL} onPick={() => choosePlace(LOCAL)} />
            {servers.map((row) => (
              <PlaceRow
                key={row.id}
                name={row.name}
                detail={online[row.id] === false ? "Offline" : undefined}
                icon="server.rack"
                on={place === row.id}
                disabled={online[row.id] !== true}
                onPick={() => choosePlace(row.id)}
              />
            ))}
            {servers.length === 0 ? <p className="px-2 py-1.5 text-[11px] text-muted">No paired servers</p> : null}
          </div>
        ) : null}
      </div>
      <div className="flex flex-col gap-0.5 px-1.5 py-1.5">
        {choices.map((row) => {
          const on = kind === row.id;
          return (
            <button
              key={row.id}
              type="button"
              aria-pressed={on}
              onClick={() => chooseKind(row.id)}
              className={`flex h-7 w-full cursor-pointer items-center gap-2 rounded-[6px] px-1.5 text-left text-[12px] text-white ${
                on ? "bg-select" : "hover:bg-wash"
              }`}
            >
              <Symbol name={row.icon} className="size-3.5 shrink-0 text-white/70" />
              <span className="min-w-0 flex-1 truncate">{row.label}</span>
            </button>
          );
        })}
      </div>
      <div className="flex flex-col gap-1.5 px-2 pb-2">
        <input
          ref={field}
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value);
            setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            event.stopPropagation();
            void submit();
          }}
          disabled={busy}
          placeholder={kind === "clone" ? "https://github.com/org/repo.git" : "Project name"}
          aria-label={kind === "clone" ? "GitHub URL" : "Project name"}
          autoCorrect="off"
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          className="h-8 w-full rounded-[7px] border border-line/80 bg-inset px-2 text-[12px] text-white outline-none placeholder:text-white/40 disabled:opacity-60"
        />
        {error ? <p className="m-0 text-[11px] text-err">{error}</p> : null}
        <Button
          type="button"
          variant="primary"
          size="sm"
          className="w-full"
          disabled={busy}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            void submit();
          }}
        >
          {busy ? (kind === "clone" ? "Cloning…" : "Creating…") : kind === "clone" ? "Clone" : "Create"}
        </Button>
      </div>
    </div>
  );
}

function PlaceRow({
  name,
  detail,
  icon,
  on,
  disabled,
  onPick,
}: {
  name: string;
  detail?: string;
  icon: string;
  on: boolean;
  disabled?: boolean;
  onPick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onPick}
      className={`flex h-7 w-full items-center gap-2 rounded-[6px] px-1.5 text-left text-[12px] ${
        disabled ? "cursor-not-allowed text-white/35" : on ? "cursor-pointer bg-select text-white" : "cursor-pointer text-white hover:bg-wash"
      }`}
    >
      <Symbol name={icon} className="size-3 shrink-0" />
      <span className="min-w-0 flex-1 truncate">{name}</span>
      {detail ? <span className="shrink-0 text-[11px] text-muted">{detail}</span> : null}
    </button>
  );
}
