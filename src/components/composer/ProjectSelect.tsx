import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { motion } from "motion/react";
import { isSameProject, projectMenuRows, projectMenuSections, type ProjectGroupRow } from "../../lib/all-projects";
import { isGlobalCaptainHome } from "../../lib/captain-profile";
import {
  folderName,
  isExistingProjectName,
  looksLikeGitUrl,
  projectKey,
  repoNameFromUrl,
  sanitizeProjectName,
  type ProjectRow,
} from "../../lib/core";
import { loadProjectFavorites } from "../../lib/prefs";
import * as api from "../../lib/tauri";
import type { AgentServer } from "../../lib/tauri";
import { ProjectMark } from "../ProjectMark";
import { Symbol } from "../Symbol";
import { Button } from "../ui/button";
import { chipStateClass, composerChipClass } from "../ui/styles";
import { menuFixedStyle, MODEL_MENU_EASE, readMenuAnchor, sameMenuAnchor, scrollMenuRow, type MenuAnchor } from "./menuEase";

const LOCAL = "local";
const MENU_WIDTH = 340;
const MENU_HEIGHT = 400;
const CREATE_HEIGHT = 200;
const formFieldClass = "h-9 w-full rounded-[10px] bg-wash px-3 text-[13px] text-ink outline-none transition-[background-color,box-shadow] duration-150";
type CreateKind = "local" | "server" | "clone";

export type CreatedProject = { name: string; remote: boolean };

function menuRows(projects: ProjectRow[], groups: ProjectGroupRow[], favorites: string[], query: string) {
  const sections = projectMenuSections(projectMenuRows(projects, groups, query), favorites);
  return { ...sections, rows: [...sections.pinned, ...sections.rest] };
}

export function ProjectSelect({
  workspace,
  projects,
  groups = [],
  onOpen,
}: {
  workspace: string;
  projects: ProjectRow[];
  groups?: ProjectGroupRow[];
  onOpen: (path: string, created?: CreatedProject) => void;
  /** Kept so older callers can still pass it. Creating a project happens in this menu. */
  onNew?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const [creating, setCreating] = useState(false);
  const [favorites, setFavorites] = useState<string[]>([]);
  /** Fixed while open, so typing does not resize the menu. */
  const [wanted, setWanted] = useState(MENU_HEIGHT);
  const ref = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [menuAbove, setMenuAbove] = useState(true);
  const needle = query.trim();
  const { pinned, rest, rows: shown } = menuRows(projects, groups, favorites, query);
  const count = shown.length + 1;
  const cursorIndex = Math.max(0, Math.min(cursor, count - 1));
  const current = projects.find((row) => projectKey(row.path) === projectKey(workspace));
  const label = isGlobalCaptainHome(workspace)
    ? "No project"
    : current?.name || (workspace ? folderName(workspace) : "Project");
  const hereRemote = Boolean(current?.remote);

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const node = button.current;
      if (!node) return;
      const next = readMenuAnchor(node, wanted + 6);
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
  }, [open, wanted]);

  useEffect(() => {
    if (!open) return;
    function onDoc(ev: MouseEvent) {
      const target = ev.target as Node;
      if (ref.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    }
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function onKey(ev: globalThis.KeyboardEvent) {
      if (ev.key !== "Escape") return;
      if (creating) setCreating(false);
      else setOpen(false);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, creating]);

  useEffect(() => {
    if (!open || creating) return;
    const focus = window.setTimeout(() => search.current?.focus({ preventScroll: true }), 0);
    return () => window.clearTimeout(focus);
  }, [open, creating]);

  useEffect(() => {
    if (!open || creating) return;
    const node = list.current;
    const row = node?.querySelector<HTMLElement>("[data-cursor='true']");
    if (node && row) scrollMenuRow(node, row);
  }, [open, creating, cursorIndex]);

  function toggle() {
    if (open) {
      setOpen(false);
      return;
    }
    const starred = loadProjectFavorites();
    const all = menuRows(projects, groups, starred, "");
    const heads = (all.pinned.length ? 1 : 0) + (all.rest.length ? 1 : 0);
    // Search and footer, list padding, section heads, and the rows themselves.
    setWanted(Math.min(MENU_HEIGHT, Math.max(CREATE_HEIGHT, 114 + heads * 36 + all.rows.length * 31)));
    setFavorites(starred);
    setQuery("");
    setCreating(false);
    const index = all.rows.findIndex(({ row }) => projectKey(row.path) === projectKey(workspace));
    setCursor(index >= 0 ? index : 0);
    setOpen(true);
  }

  function searchFor(next: string) {
    setQuery(next);
    setCursor(0);
  }

  function placeCursor(next: number) {
    setCursor(((next % count) + count) % count);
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

  function created(path: string, project: CreatedProject) {
    setOpen(false);
    setCreating(false);
    onOpen(path, project);
  }

  const room = anchor ? (menuAbove ? anchor.top : window.innerHeight - anchor.bottom) - 16 : MENU_HEIGHT;
  const sections = [
    { key: "pinned", label: "Favorites", rows: pinned, start: 0 },
    { key: "rest", label: "Projects", rows: rest, start: pinned.length },
  ].filter((section) => section.rows.length);
  const onCreate = cursorIndex === shown.length;

  return (
    <div className="relative max-w-[38%]" ref={ref}>
      <button
        ref={button}
        type="button"
        title={current?.server?.remotePath || workspace || "Project"}
        aria-expanded={open}
        aria-label="Project"
        onMouseDown={(event) => event.preventDefault()}
        onClick={toggle}
        className={`${composerChipClass} w-full ${chipStateClass(open)}`}
      >
        <Symbol name={hereRemote ? "server.rack" : "desktopcomputer"} className="size-3 shrink-0 opacity-80" />
        <span className="min-w-0 flex-1 truncate text-left">{label}</span>
        <Symbol name="chevron.down" className="size-2.5 shrink-0 opacity-50" />
      </button>
      {open && anchor
        ? createPortal(
          <motion.div
            ref={menuRef}
            role="dialog"
            aria-label={creating ? "New project" : "Choose a project"}
            initial={{ opacity: 0, y: menuAbove ? 8 : -8, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={{ duration: 0.18, ease: MODEL_MENU_EASE }}
            style={{
              ...menuFixedStyle(anchor, menuAbove, "right"),
              // Keep the right edge on the chip unless that pushes the menu off screen.
              right: Math.max(8, Math.min(window.innerWidth - anchor.right, window.innerWidth - MENU_WIDTH - 8)),
              width: MENU_WIDTH,
              maxWidth: "calc(100vw - 16px)",
              height: creating ? undefined : Math.min(wanted, Math.max(220, room)),
              maxHeight: Math.max(220, room),
              [menuAbove ? "marginBottom" : "marginTop"]: 6,
            }}
            onMouseDown={(event) => {
              if (!(event.target instanceof HTMLInputElement)) event.preventDefault();
            }}
            className={`model-menu z-[70] flex flex-col overflow-hidden ${menuAbove ? "origin-bottom-right" : "origin-top-right"}`}
          >
            {creating ? (
              <NewProjectCard projects={projects} initial={shown.length && !looksLikeGitUrl(needle) ? "" : needle} onBack={() => setCreating(false)} onCreated={created} />
            ) : (
              <>
                <div className="flex h-11 shrink-0 items-center gap-2.5 border-b border-ink/8 px-4">
                  <Symbol name="magnifyingglass" className="size-3.5 shrink-0 text-muted" />
                  <input
                    ref={search}
                    value={query}
                    onChange={(event) => searchFor(event.target.value)}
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
                        searchFor("");
                      }
                    }}
                    placeholder="Search projects"
                    aria-label="Search projects"
                    role="combobox"
                    aria-expanded
                    aria-controls="project-menu-list"
                    spellCheck={false}
                    autoComplete="off"
                    autoCorrect="off"
                    className="h-full min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-muted"
                  />
                  {query ? (
                    <button
                      type="button"
                      aria-label="Clear search"
                      onClick={() => searchFor("")}
                      className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full bg-wash text-muted hover:text-ink"
                    >
                      <Symbol name="xmark" className="size-2.5" />
                    </button>
                  ) : null}
                </div>
                <div
                  id="project-menu-list"
                  ref={list}
                  role="listbox"
                  aria-label="Projects"
                  className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-2 py-2.5"
                >
                  {sections.length ? (
                    sections.map((section) => (
                      <div key={section.key} role="group" aria-label={section.label} className="shrink-0">
                        <div className="flex h-6 items-center gap-1.5 px-2.5 pb-1 text-[11px] font-semibold text-muted">
                          {section.key === "pinned" ? <Symbol name="star.fill" className="size-3 shrink-0 text-warn" /> : null}
                          <span className="min-w-0 flex-1 truncate">{section.label}</span>
                          <span className="font-normal text-muted/70 tabular-nums">{section.rows.length}</span>
                        </div>
                        <div className="flex flex-col gap-px">
                          {section.rows.map(({ row, depth }, offset) => {
                            const index = section.start + offset;
                            const selected = projectKey(row.path) === projectKey(workspace);
                            const hot = index === cursorIndex;
                            const child = depth > 0;
                            const group = !child && groups.some((item) => isSameProject(item.path, row.path));
                            const where = row.server?.machineName || row.server?.host || "";
                            return (
                              <button
                                key={row.path}
                                type="button"
                                role="option"
                                tabIndex={-1}
                                aria-selected={selected}
                                data-cursor={hot ? "true" : undefined}
                                title={where ? `${where} · ${row.path}` : row.path}
                                onMouseMove={() => {
                                  if (!hot) setCursor(index);
                                }}
                                onClick={() => pick(index)}
                                className={`relative flex h-[30px] w-full shrink-0 cursor-pointer items-center gap-2.5 rounded-[8px] pr-2.5 text-left text-[13px] transition-colors duration-100 ${
                                  child ? "pl-9" : "pl-2.5"
                                } ${hot ? "bg-wash-strong text-ink" : selected ? "bg-wash text-ink" : "text-ink/90"}`}
                              >
                                {child ? <span aria-hidden className="absolute inset-y-[-1px] left-[17px] w-px bg-ink/12" /> : null}
                                {group ? (
                                  <Symbol name="rectangle.stack" className={`size-4 shrink-0 ${selected ? "text-accent" : "text-muted"}`} />
                                ) : (
                                  <ProjectMark path={row.path} remote={Boolean(row.remote)} active={selected} className="size-4" />
                                )}
                                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                                  <span className={`min-w-0 truncate ${selected ? "font-medium" : ""}`}>{row.name}</span>
                                  {selected ? <Symbol name="checkmark" className="size-3 shrink-0 text-accent" /> : null}
                                </span>
                                {row.missing ? (
                                  <span className="shrink-0 text-[11px] text-warn">Folder missing</span>
                                ) : row.remote ? (
                                  <span className="flex max-w-[110px] shrink-0 items-center gap-1 rounded-full bg-wash px-2 text-[11px] leading-5 text-muted">
                                    <Symbol name="server.rack" className="size-3 shrink-0" />
                                    <span className="truncate">{where || "Server"}</span>
                                  </span>
                                ) : null}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ))
                  ) : (
                    <p className="m-auto max-w-full truncate px-4 text-[12px] text-muted">
                      {needle ? `No projects match “${needle}”` : "No projects yet"}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2 border-t border-ink/8 px-2 py-2">
                  <button
                    type="button"
                    tabIndex={-1}
                    onMouseMove={() => {
                      if (!onCreate) setCursor(shown.length);
                    }}
                    onClick={() => pick(shown.length)}
                    className={`flex h-[30px] min-w-0 cursor-pointer items-center gap-2.5 rounded-[max(0px,calc(18px*var(--ui-radius)-8px))] px-2.5 text-[13px] transition-colors duration-100 ${
                      onCreate ? "bg-wash-strong text-ink" : "text-ink/90"
                    }`}
                  >
                    <Symbol name="plus" className="mx-px size-3.5 shrink-0 text-accent" />
                    <span className="truncate">{needle && !shown.length ? `Create “${needle}”` : "New project"}</span>
                  </button>
                  <span className="ml-auto shrink-0 pr-2 text-[11px] text-muted">↑↓ move · ↵ select</span>
                </div>
              </>
            )}
          </motion.div>,
          document.body,
        )
        : null}
    </div>
  );
}

function NewProjectCard({
  projects,
  initial,
  onBack,
  onCreated,
}: {
  projects: ProjectRow[];
  initial: string;
  onBack: () => void;
  onCreated: (path: string, project: CreatedProject) => void;
}) {
  const [kind, setKind] = useState<CreateKind>(looksLikeGitUrl(initial) ? "clone" : "local");
  const [place, setPlace] = useState(LOCAL);
  const [placesOpen, setPlacesOpen] = useState(false);
  const [draft, setDraft] = useState(initial);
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
    setPlacesOpen(false);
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
          const path = await api.cloneRemoteRepo(url, server.machine_id, `${home.replace(/\/$/, "")}/projects/${name}`);
          onCreated(path, { name, remote: true });
          return;
        }
        const path = await api.cloneRepo(url);
        onCreated(path, { name: folderName(path), remote: false });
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
        const path = await api.createRemoteProject(name, server.machine_id, `${home.replace(/\/$/, "")}/projects/${name}`);
        onCreated(path, { name, remote: true });
        return;
      }
      onCreated(await api.createProject(name), { name, remote: false });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  const choices: { id: CreateKind; label: string; icon: string; hint: string }[] = [
    { id: "local", label: "Local", icon: "desktopcomputer", hint: "An empty project on this computer." },
    { id: "server", label: "Server", icon: "server.rack", hint: "An empty project on a paired server." },
    { id: "clone", label: "Clone", icon: "square.and.arrow.down", hint: "Copy a repository from GitHub or another Git host." },
  ];
  const showPlace = kind === "server" || (kind === "clone" && servers.length > 0);

  return (
    <motion.div initial={{ opacity: 0, x: 8 }} animate={{ opacity: 1, x: 0 }} transition={{ duration: 0.16, ease: MODEL_MENU_EASE }} className="flex min-h-0 flex-col">
      <div className="flex h-11 shrink-0 items-center gap-1.5 border-b border-ink/8 px-2">
        <button
          type="button"
          aria-label="Back to projects"
          title="Back"
          disabled={busy}
          onClick={onBack}
          className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[8px] text-muted hover:bg-wash hover:text-ink disabled:opacity-40"
        >
          <Symbol name="chevron.left" className="size-3.5" />
        </button>
        <span className="text-[13px] font-medium text-ink">New project</span>
      </div>
      <div className="flex min-h-0 flex-col gap-3 overflow-y-auto p-3">
        <div>
          <div role="group" aria-label="Kind of project" className="grid grid-cols-3 gap-0.5 rounded-[11px] bg-wash p-0.5">
            {choices.map((row) => {
              const on = kind === row.id;
              return (
                <button
                  key={row.id}
                  type="button"
                  aria-pressed={on}
                  disabled={busy}
                  onClick={() => chooseKind(row.id)}
                  className={`flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-[9px] text-[12px] transition-colors duration-150 ${
                    on ? "bg-wash-strong font-medium text-ink shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-ink)_8%,transparent)]" : "text-muted hover:text-ink"
                  }`}
                >
                  <Symbol name={row.icon} className="size-3 shrink-0" />
                  {row.label}
                </button>
              );
            })}
          </div>
          <p className="m-0 px-1 pt-1.5 text-[11px] text-muted">{choices.find((row) => row.id === kind)?.hint}</p>
        </div>
        {showPlace ? (
          <div>
            <button
              type="button"
              aria-expanded={placesOpen}
              aria-label={`Location: ${kind === "server" && !server ? "none" : placeName}`}
              disabled={busy || servers.length === 0}
              onClick={() => setPlacesOpen((current) => !current)}
              className={`${formFieldClass} flex cursor-pointer items-center gap-2 text-left hover:bg-wash-strong disabled:cursor-default`}
            >
              <Symbol name={server || kind === "server" ? "server.rack" : "desktopcomputer"} className="size-3.5 shrink-0 text-muted" />
              <span className="min-w-0 flex-1 truncate">{kind === "server" && !server ? "No paired servers" : placeName}</span>
              {servers.length ? (
                <Symbol name="chevron.down" className={`size-3 shrink-0 text-muted transition-transform ${placesOpen ? "rotate-180" : ""}`} />
              ) : (
                <span className="shrink-0 text-[11px] text-muted">Pair one in Settings</span>
              )}
            </button>
            {placesOpen ? (
              <div className="mt-1 flex max-h-32 flex-col gap-px overflow-y-auto rounded-[10px] bg-wash p-1">
                {kind === "clone" ? (
                  <PlaceRow name="This Mac" icon="desktopcomputer" on={place === LOCAL} onPick={() => choosePlace(LOCAL)} />
                ) : null}
                {servers.map((row) => (
                  <PlaceRow
                    key={row.id}
                    name={row.name}
                    detail={online[row.id] === false ? "Offline" : online[row.id] == null ? "Checking…" : undefined}
                    icon="server.rack"
                    on={place === row.id}
                    disabled={online[row.id] !== true}
                    onPick={() => choosePlace(row.id)}
                  />
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
        <div>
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
            className={`${formFieldClass} placeholder:text-muted focus:shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_60%,transparent)] disabled:opacity-50`}
          />
          {error ? <p role="alert" className="m-0 px-1 pt-1.5 text-[11px] break-words text-err">{error}</p> : null}
        </div>
      </div>
      <div className="flex shrink-0 items-center justify-end gap-1.5 border-t border-ink/8 px-3 py-2.5">
        <Button type="button" variant="toolbar" disabled={busy} onClick={onBack}>
          Cancel
        </Button>
        <Button
          type="button"
          variant="primary"
          className="min-w-20"
          disabled={busy || !draft.trim()}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            void submit();
          }}
        >
          {busy ? (kind === "clone" ? "Cloning…" : "Creating…") : kind === "clone" ? "Clone" : "Create"}
        </Button>
      </div>
    </motion.div>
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
      className="flex h-7 w-full shrink-0 cursor-pointer items-center gap-2 rounded-[8px] px-2 text-left text-[12px] text-ink hover:bg-wash-strong disabled:cursor-default disabled:text-muted disabled:hover:bg-transparent"
    >
      <Symbol name={icon} className="size-3 shrink-0 text-muted" />
      <span className="min-w-0 flex-1 truncate">{name}</span>
      {detail ? <span className="shrink-0 text-[11px] text-muted">{detail}</span> : null}
      {on ? <Symbol name="checkmark" className="size-3 shrink-0 text-accent" /> : null}
    </button>
  );
}
