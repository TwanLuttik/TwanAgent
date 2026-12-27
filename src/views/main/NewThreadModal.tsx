import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "motion/react";
import { projectMenuRows } from "../../lib/all-projects";
import { folderName, isExistingProjectName, looksLikeGitUrl, projectKey, sanitizeProjectName } from "../../lib/core";
import { newThreadKind, newThreadOpen, setNewThreadOpen, subscribeNewThread } from "../../lib/new-thread-open";
import { threadSources, type ThreadSourceId } from "../../lib/new-thread";
import { useProjectGroups } from "../../lib/project-groups";
import * as api from "../../lib/tauri";
import { useApp } from "../../state/app-state";
import { Symbol } from "../../components/Symbol";
import { menuSurfaceClass } from "../../components/ui/styles";
import { useMain } from "./context";
import { SessionComposer } from "./SessionComposer";

type View = "thread" | "source";

/** A new conversation floats over the window. Esc returns to the last chat. */
export function NewThreadModal() {
  const {
    allProjectGroups,
    assignDraftProject,
    clearWorkspace,
    folderOpen,
    openFolder,
    openSettings,
    setSettingsTab,
    workspace,
  } = useMain();
  const { setFlash } = useApp();
  const groups = useProjectGroups();
  const [view, setView] = useState<View>("thread");
  const [menu, setMenu] = useState(false);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const [sourceQuery, setSourceQuery] = useState("");
  const [sourceCursor, setSourceCursor] = useState(0);
  const [machines, setMachines] = useState(1);
  const [busy, setBusy] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const sourceSearch = useRef<HTMLInputElement>(null);
  const projects = projectMenuRows(allProjectGroups, groups, query);
  const sources = threadSources(sourceQuery, machines);
  const current = allProjectGroups.find((row) => projectKey(row.path) === projectKey(workspace));
  const projectName = workspace ? current?.name || folderName(workspace) : "No project";

  useEffect(() => {
    let gone = false;
    void api
      .listAgentServers()
      .then((rows) => {
        if (!gone) setMachines(1 + rows.filter((row) => row.paired).length);
      })
      .catch(() => {
        if (!gone) setMachines(1);
      });
    return () => {
      gone = true;
    };
  }, []);

  useEffect(() => {
    if (menu) search.current?.focus();
  }, [menu]);

  useEffect(() => {
    if (view === "source") sourceSearch.current?.focus();
  }, [view]);

  function closeThread() {
    setNewThreadOpen(false);
  }

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (!open || folderOpen || event.key !== "Escape" || event.defaultPrevented) return;
      if (menu) {
        event.preventDefault();
        setMenu(false);
        return;
      }
      if (view === "source") {
        event.preventDefault();
        setView("thread");
        return;
      }
      event.preventDefault();
      closeThread();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  function pickProject(path: string) {
    setMenu(false);
    setQuery("");
    if (!path) {
      if (workspace) clearWorkspace();
      return;
    }
    if (projectKey(path) !== projectKey(workspace)) assignDraftProject(path);
  }

  async function openSource(id: ThreadSourceId) {
    if (busy) return;
    if (id === "folder") {
      openFolder();
      return;
    }
    const typed = sourceQuery.trim();
    try {
      if (id === "github" || id === "git") {
        if (!looksLikeGitUrl(typed)) {
          setFlash({ kind: "err", text: id === "github" ? "Paste a GitHub URL." : "Paste a Git URL." });
          return;
        }
        setBusy(true);
        assignDraftProject(await api.cloneRepo(typed));
        setView("thread");
        setSourceQuery("");
        return;
      }
      const name = sanitizeProjectName(typed);
      if (!name) {
        setFlash({ kind: "err", text: "Type a project name." });
        return;
      }
      if (isExistingProjectName(name, allProjectGroups)) {
        setFlash({ kind: "err", text: `${name} already exists.` });
        return;
      }
      setBusy(true);
      assignDraftProject(await api.createProject(name));
      setView("thread");
      setSourceQuery("");
    } catch (err) {
      setFlash({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  const open = useSyncExternalStore(subscribeNewThread, newThreadOpen, () => false);
  const captain = newThreadKind() === "captain";
  const menuCount = projects.length + 1;
  const menuIndex = Math.max(0, Math.min(cursor, menuCount));
  const sourceIndex = sources.length ? Math.max(0, Math.min(sourceCursor, sources.length - 1)) : 0;

  return createPortal(
    <AnimatePresence>
      {open ? (
    <motion.div
      key="new-thread"
      className="fixed inset-0 z-[60] flex items-center justify-center px-4"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.16, ease: [0.2, 0, 0, 1] }}
    >
      <button
        type="button"
        aria-label="Close"
        className="absolute inset-0 bg-black/40"
        onClick={closeThread}
      />
      <motion.div
        className="relative w-full max-w-[680px]"
        initial={{ opacity: 0, y: 12, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0, y: 8, scale: 0.98 }}
        transition={{ duration: 0.18, ease: [0.2, 0, 0, 1] }}
      >
        <div
          role="dialog"
          aria-label={view === "source" ? "Where does this project live?" : captain ? "Captain" : "New thread"}
          data-drop-chat="new-thread"
          className="rounded-[16px] border border-line/50 bg-canvas shadow-[0_24px_80px_-24px_rgb(0_0_0/0.65)]"
        >
          {view === "thread" ? (
            <>
              <div className={`flex items-center gap-1.5 border-b border-line/30 px-3 py-2.5 ${menu ? "relative z-20" : ""}`}>
                <div className="relative min-w-0">
                  <button
                    type="button"
                    aria-expanded={menu}
                    aria-haspopup="menu"
                    onClick={() => {
                      setMenu((open) => !open);
                      setQuery("");
                      const index = projects.findIndex(({ row }) => projectKey(row.path) === projectKey(workspace));
                      setCursor(index >= 0 ? index : 0);
                    }}
                    className="flex max-w-[240px] cursor-pointer items-center gap-1.5 rounded-[6px] px-1.5 py-1 text-[13px] text-ink hover:bg-wash"
                  >
                    <Symbol name={current?.remote ? "server.rack" : "folder"} className="size-3.5 shrink-0 text-muted" />
                    <span className="truncate">{projectName}</span>
                  </button>
                  {menu ? (
                    <div role="menu" aria-label="Projects" className={`absolute top-full left-0 z-20 mt-1 flex w-[280px] flex-col overflow-hidden ${menuSurfaceClass}`}>
                      <div className="flex items-center gap-2 border-b border-line/50 px-2.5">
                        <Symbol name="magnifyingglass" className="size-3.5 shrink-0 text-muted" />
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
                              setCursor((menuIndex + 1) % (menuCount + 1));
                            } else if (event.key === "ArrowUp") {
                              event.preventDefault();
                              setCursor((menuIndex + menuCount) % (menuCount + 1));
                            } else if (event.key === "Enter") {
                              event.preventDefault();
                              if (menuIndex < projects.length) pickProject(projects[menuIndex]?.row.path ?? "");
                              else if (menuIndex === projects.length) pickProject("");
                              else {
                                setMenu(false);
                                openFolder();
                              }
                            }
                          }}
                          placeholder="Search projects"
                          aria-label="Search projects"
                          className="h-9 min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-muted"
                        />
                      </div>
                      <div className="max-h-64 overflow-auto p-1">
                        {projects.map(({ row, depth }, index) => {
                          const selected = projectKey(row.path) === projectKey(workspace);
                          return (
                            <button
                              key={row.path}
                              type="button"
                              role="menuitemradio"
                              aria-checked={selected}
                              onMouseEnter={() => setCursor(index)}
                              onClick={() => pickProject(row.path)}
                              className={`flex h-8 w-full cursor-pointer items-center gap-2 rounded-[6px] text-left text-[13px] ${
                                depth ? "pr-2 pl-7" : "px-2"
                              } ${index === menuIndex || selected ? "bg-select" : "hover:bg-wash"}`}
                            >
                              <Symbol name="folder" className="size-3.5 shrink-0 text-muted" />
                              <span className="min-w-0 flex-1 truncate">{row.name}</span>
                              <Symbol name="checkmark" className={`size-3.5 shrink-0 ${selected ? "opacity-100" : "opacity-0"}`} />
                            </button>
                          );
                        })}
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={!workspace}
                          onMouseEnter={() => setCursor(projects.length)}
                          onClick={() => pickProject("")}
                          className={`flex h-8 w-full cursor-pointer items-center gap-2 rounded-[6px] px-2 text-left text-[13px] ${
                            menuIndex === projects.length || !workspace ? "bg-select" : "hover:bg-wash"
                          }`}
                        >
                          <Symbol name="folder" className="size-3.5 shrink-0 text-muted" />
                          <span className="min-w-0 flex-1">No project</span>
                          <Symbol name="checkmark" className={`size-3.5 shrink-0 ${workspace ? "opacity-0" : "opacity-100"}`} />
                        </button>
                      </div>
                      <div className="border-t border-line/50 p-1">
                        <button
                          type="button"
                          onMouseEnter={() => setCursor(projects.length + 1)}
                          onClick={() => {
                            setMenu(false);
                            openFolder();
                          }}
                          className={`flex h-8 w-full cursor-pointer items-center gap-2 rounded-[6px] px-2 text-left text-[13px] ${
                            menuIndex === projects.length + 1 ? "bg-select" : "hover:bg-wash"
                          }`}
                        >
                          <Symbol name="plus" className="size-3.5 shrink-0" />
                          New project
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setMenu(false);
                            setNewThreadOpen(false);
                            setSettingsTab("projects");
                            openSettings();
                          }}
                          className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-[6px] px-2 text-left text-[13px] hover:bg-wash"
                        >
                          <Symbol name="gearshape" className="size-3.5 shrink-0 text-muted" />
                          Manage projects
                        </button>
                      </div>
                    </div>
                  ) : null}
                </div>
                <Symbol name="chevron.right" className="size-3 shrink-0 text-muted" />
                <span className="px-1.5 py-1 text-[13px] text-ink">{captain ? "Captain" : "New thread"}</span>
              </div>
              <SessionComposer placement="thread" />
            </>
          ) : (
            <div>
              <div className="flex items-center gap-2 border-b border-line/30 px-3">
                <Symbol name="magnifyingglass" className="size-4 shrink-0 text-muted" />
                <input
                  ref={sourceSearch}
                  value={sourceQuery}
                  onChange={(event) => {
                    setSourceQuery(event.target.value);
                    setSourceCursor(0);
                  }}
                  onKeyDown={(event) => {
                    if (!sources.length) return;
                    if (event.key === "ArrowDown") {
                      event.preventDefault();
                      setSourceCursor((sourceIndex + 1) % sources.length);
                    } else if (event.key === "ArrowUp") {
                      event.preventDefault();
                      setSourceCursor((sourceIndex - 1 + sources.length) % sources.length);
                    } else if (event.key === "Enter") {
                      event.preventDefault();
                      const row = sources[sourceIndex];
                      if (row) void openSource(row.id);
                    }
                  }}
                  placeholder="Search sources"
                  aria-label="Search sources"
                  className="h-11 min-w-0 flex-1 bg-transparent text-[14px] text-ink outline-none placeholder:text-muted"
                />
              </div>
              <p className="m-0 px-4 pt-3 pb-1 text-[12px] text-muted">Where does this project live?</p>
              <div className="p-1" role="listbox" aria-label="Project sources">
                {sources.length ? (
                  sources.map((row, index) => (
                    <button
                      key={row.id}
                      type="button"
                      role="option"
                      aria-selected={index === sourceIndex}
                      disabled={busy}
                      onMouseEnter={() => setSourceCursor(index)}
                      onClick={() => void openSource(row.id)}
                      className={`flex w-full cursor-pointer items-center gap-3 rounded-[8px] px-2.5 py-2 text-left ${
                        index === sourceIndex ? "bg-wash" : "hover:bg-wash"
                      }`}
                    >
                      <span className="flex size-7 shrink-0 items-center justify-center rounded-[6px] bg-inset text-muted">
                        <Symbol name={sourceIcon(row.id)} className="size-3.5" />
                      </span>
                      <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{row.title}</span>
                      <span className="shrink-0 text-[12px] text-muted">{row.hint}</span>
                    </button>
                  ))
                ) : (
                  <p className="px-3 py-3 text-[13px] text-muted">No matching sources</p>
                )}
              </div>
            </div>
          )}
        </div>
        {view === "source" ? (
          <div className="mt-3 flex items-center justify-end text-[12px] text-muted">
            <button type="button" className="cursor-pointer hover:text-ink" onClick={() => setView("thread")}>
              Close
            </button>
          </div>
        ) : null}
      </motion.div>
    </motion.div>
      ) : null}
    </AnimatePresence>,
    document.body,
  );
}

function sourceIcon(id: ThreadSourceId): string {
  if (id === "github") return "link";
  if (id === "folder") return "folder";
  if (id === "git") return "square.and.arrow.down";
  return "doc";
}

