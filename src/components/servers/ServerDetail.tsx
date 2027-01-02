import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useGuardedEdit, type ReportEdit } from "../../hooks/useServersGuard";
import { cn } from "../../lib/cn";
import { formatTokenCount } from "../../lib/context";
import type { DetectedMcpServer } from "../../lib/mcp";
import { WINDOWS_GIT_NOTE, WINDOWS_SYNC_NOTE } from "../../lib/remote-path";
import { hostLabel, loginLabel, machineKind } from "../../lib/server-add";
import type { AgentServer, ServerCli, ServerHost, ServerProject, ServerProviderKeys, ServerStorage } from "../../lib/tauri";
import * as api from "../../lib/tauri";
import { formatBytes, formatUsd, rangeStartMs, serverUsage, type UsageEvent, type UsageRange } from "../../lib/usage";
import { GridLoader } from "../GridLoader";
import { GithubTokenRow } from "./GithubTokenRow";
import { Symbol } from "../Symbol";
import { Button, IconButton, searchFieldClass, Segmented } from "../ui";
import { useInnerEscape } from "../ui/dialog";
import {
  Card,
  CopyBar,
  Item,
  keyHere,
  Line,
  newerVersion,
  Notice,
  PROVIDERS,
  ProviderMark,
  rowPress,
  Section,
  Status,
  surface,
  Tag,
  ThisComputer,
  thisComputer,
  Tile,
  toneText,
  versionLabel,
  type CopyProgress,
  type LocalKeys,
  type ProviderId,
} from "./ServerChrome";
import { HostStats, HostStatsSkeleton } from "./HostStats";
import { reachOf, ServerTile, type InstallView } from "./ServerRow";
import { McpLoginSelect } from "./ServerSetupFlow";
import { HeaderBack, InHeader } from "./ServersHeader";

type Tab = "overview" | "tools" | "connection";

function addedOn(iso: string | undefined): string {
  if (!iso) return "Not recorded";
  const day = iso.slice(0, 10);
  const [year, month, date] = day.split("-").map(Number);
  if (!year || !month || !date) return day || "Not recorded";
  return new Date(year, month - 1, date).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function rangePhrase(range: UsageRange): string {
  if (range === "24h") return "the last 24 hours";
  return `the last ${range} days`;
}

function listOf(labels: string[]): string {
  if (labels.length <= 2) return labels.join(" and ");
  return `${labels.slice(0, -1).join(", ")}, and ${labels[labels.length - 1]}`;
}

function ServerName({
  name,
  disabled,
  guard,
  onRename,
}: {
  name: string;
  disabled: boolean;
  guard: ReportEdit;
  onRename: (name: string) => Promise<void>;
}) {
  const [draft, setDraft] = useState(name);
  const [editing, setEditing] = useState(false);
  // Set while the dialog asks whether to drop the draft. Losing focus then saves nothing.
  const parked = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => setDraft(name), [name]);
  const next = draft.trim();
  function discard() {
    parked.current = true;
    setDraft(name);
    setEditing(false);
    input.current?.blur();
    parked.current = false;
  }
  useInnerEscape(input, editing, discard);
  useGuardedEdit(
    guard,
    editing
      ? {
          hold: { kind: "rename", name, changed: next !== "" && next !== name },
          step: discard,
          park: () => {
            parked.current = true;
          },
          discard,
        }
      : null,
  );
  function commit() {
    if (parked.current) return;
    setEditing(false);
    if (!next || next === name) {
      setDraft(name);
      return;
    }
    void onRename(next).catch(() => setDraft(name));
  }
  const face = "text-[20px] leading-7 font-semibold tracking-[-0.02em]";
  return (
    <div className="group/name flex min-w-0 items-center gap-1">
      {/* The hidden copy sizes the field, so the pencil sits right after the name. */}
      <span className={cn("-ml-1.5 inline-grid min-w-0", face)}>
        <span aria-hidden className="invisible col-start-1 row-start-1 truncate px-1.5 whitespace-pre">
          {draft || " "}
        </span>
        <input
          ref={input}
          aria-label="Server name"
          size={1}
          value={draft}
          disabled={disabled}
          maxLength={80}
          spellCheck={false}
          onChange={(ev) => setDraft(ev.target.value)}
          onFocus={() => {
            parked.current = false;
            setEditing(true);
          }}
          onBlur={commit}
          onKeyDown={(ev) => {
            if (ev.key === "Enter") {
              ev.preventDefault();
              ev.currentTarget.blur();
            }
          }}
          className="col-start-1 row-start-1 m-0 w-full min-w-0 truncate rounded-[6px] bg-transparent px-1.5 text-ink outline-none hover:bg-ink/[0.05] focus:bg-ink/[0.06] focus:ring-2 focus:ring-accent/30"
        />
      </span>
      <IconButton
        tone="flat"
        label="Rename server"
        disabled={disabled}
        className="opacity-0 group-hover/name:opacity-100 focus-visible:opacity-100"
        onClick={() => {
          input.current?.focus();
          input.current?.select();
        }}
      >
        <Symbol name="pencil" className="size-3.5" />
      </IconButton>
    </div>
  );
}

export function ServerDetail({
  row,
  status,
  projects,
  projectsLoading,
  copy,
  openingPath,
  storage,
  git,
  windows = false,
  keys,
  localKeys,
  busy,
  error,
  guard,
  onBack,
  onInstall,
  onPair,
  onRemove,
  onWipe,
  onRotate,
  onRecheck,
  onMove,
  onOpenProject,
  onCopyKeys,
  onInstallGit,
  onSyncCapabilities,
  clis,
  updatingCli = "",
  onUpdateCli,
  mcpName,
  localMcp,
  onMcpName,
  mountPaths,
  onRename,
  reach = null,
  host = undefined,
  hostPending = false,
}: {
  row: AgentServer;
  status: InstallView | undefined;
  projects: ServerProject[];
  projectsLoading: boolean;
  copy: CopyProgress | null;
  openingPath: string | null;
  storage: ServerStorage | null;
  git: boolean | "checking";
  /** A Windows host, where git is installed by hand. */
  windows?: boolean;
  keys: ServerProviderKeys | null;
  localKeys: LocalKeys;
  busy: boolean;
  error: string | null;
  guard: ReportEdit;
  onBack: () => void;
  onInstall: () => void;
  onPair: () => void;
  onRemove: () => void;
  onWipe: () => void;
  onRotate: () => void;
  onRecheck: () => Promise<void>;
  onMove: () => void;
  onOpenProject: (project: ServerProject) => void;
  onCopyKeys: (ids: ProviderId[]) => void;
  onInstallGit: () => void;
  onSyncCapabilities: () => void;
  clis: ServerCli[] | null;
  updatingCli?: string;
  onUpdateCli: (id: ProviderId) => void;
  mcpName: string;
  localMcp: DetectedMcpServer[];
  onMcpName: (name: string) => void;
  /** Local folders whose chats run on this server. Usage is matched against these. */
  mountPaths: string[];
  onRename: (name: string) => Promise<void>;
  /** Last port check. The header uses it before SSH reports a version. */
  reach?: boolean | null;
  /** Stored CPU, memory, and disk. Null when this server has none yet. */
  host?: ServerHost | null;
  hostPending?: boolean;
}) {
  const [tab, setTab] = useState<Tab>("overview");
  const [rechecking, setRechecking] = useState(false);
  // Which control started the shared `busy`, so only that one says it is working.
  const [doing, setDoing] = useState("");
  const act = (what: string, run: () => void) => () => {
    setDoing(what);
    run();
  };
  const working = (what: string) => busy && doing === what;

  const { online } = reachOf(status, reach);
  const copying = status === "copying";
  const known = status && typeof status !== "string" ? status : null;
  const installed = Boolean(known?.installed);
  const needsToken = Boolean(known && online && installed && !row.paired);
  const unreachable = online === false;
  const version = unreachable
    ? known?.installed
      ? versionLabel(known)
      : "Unknown"
    : !known?.online || online == null
      ? "Checking…"
      : installed
        ? versionLabel(known)
        : "Not installed";
  const nextVersion = known && installed && online ? newerVersion(known) : "";
  const protocolBehind = Boolean(
    online && installed && known?.protocol && known.desktop_protocol && known.protocol < known.desktop_protocol,
  );
  const waiting = keys ? PROVIDERS.filter((provider) => keyHere(localKeys, provider.id) && !keys[provider.id]) : [];
  const cliUpdates = clis?.filter((cli) => cli.update).length ?? 0;
  const ready = Boolean(online && installed && !needsToken);
  const todo = ready ? waiting.length + (git === false ? 1 : 0) + cliUpdates : 0;
  const checking = rechecking || status === "checking";

  function recheck() {
    setRechecking(true);
    void onRecheck().finally(() => setRechecking(false));
  }

  const recheckButton = (
    <Button size="sm" disabled={busy || copying || checking} onClick={recheck}>
      {checking ? "Checking…" : "Try again"}
    </Button>
  );
  const updateButton = (
    <Button size="sm" variant="primary" disabled={busy || copying} onClick={onInstall}>
      Update
    </Button>
  );

  let banner: ReactNode = null;
  if (copying) {
    banner = (
      <div className={cn(surface, "px-3.5 py-3")}>
        <CopyBar progress={copy} />
      </div>
    );
  } else if (unreachable) {
    banner = (
      <Notice
        tone="err"
        title={`${hostLabel(row)} did not answer`}
        action={
          <>
            {recheckButton}
            <Button size="sm" variant="primary" disabled={busy} onClick={onMove}>
              Change address
            </Button>
          </>
        }
      >
        Check that the machine is on. If its IP address changed, point this server to the new one.
      </Notice>
    );
  } else if (known?.online && !installed) {
    banner = (
      <Notice
        tone="accent"
        icon="arrow.down.to.line"
        title="TwanAgent is not installed here"
        action={
          <Button size="sm" variant="primary" disabled={busy} onClick={onInstall}>
            Install
          </Button>
        }
      >
        Install it to open projects on this machine.
      </Notice>
    );
  } else if (protocolBehind) {
    banner = (
      <Notice tone="warn" title="This server is too old to open a chat" action={updateButton}>
        Update it before starting a conversation.
      </Notice>
    );
  } else if (needsToken) {
    banner = (
      <Notice
        tone="warn"
        icon="link"
        title={`${ThisComputer()} is not paired`}
        action={
          <Button size="sm" variant="primary" disabled={busy} onClick={act("pair", onPair)}>
            {working("pair") ? "Pairing…" : "Pair"}
          </Button>
        }
      >
        Pair it before opening a chat on this server.
      </Notice>
    );
  } else if (nextVersion) {
    banner = (
      <Notice tone="accent" icon="arrow.down.to.line" title={`${nextVersion} is ready`} action={updateButton}>
        This server is running {version}.
      </Notice>
    );
  }

  const tabs: { id: Tab; label: string; badge?: ReactNode }[] = [
    { id: "overview", label: "Overview" },
    {
      id: "tools",
      label: "Keys & tools",
      badge: todo ? <span className="size-1.5 rounded-full bg-warn" role="img" aria-label={`${todo} to review`} /> : undefined,
    },
    { id: "connection", label: "Connection" },
  ];

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-5">
      <HeaderBack label="Servers" onClick={onBack} />
      <InHeader at="actions">
        <IconButton tone="flat" label="Check again" disabled={busy || copying || checking} onClick={recheck}>
          {checking ? <GridLoader size={12} label="Checking" /> : <Symbol name="arrow.clockwise" className="size-3.5" />}
        </IconButton>
      </InHeader>

      <header className="flex flex-wrap items-center gap-3.5">
        <ServerTile host={row.host} online={online} size="lg" />
        <div className="min-w-48 flex-1">
          <ServerName name={row.name} disabled={busy} guard={guard} onRename={onRename} />
          <div className="flex min-w-0 items-center gap-2 text-[12px] text-muted">
            <Status online={online} />
            <span aria-hidden>·</span>
            <span className="truncate font-mono">{loginLabel(row)}</span>
          </div>
        </div>
        {unreachable && !copying ? null : (
          <Button disabled={busy || copying} onClick={onMove}>
            <Symbol name="link" className="size-3.5" />
            Change address
          </Button>
        )}
      </header>

      {banner}
      {error ? (
        <Notice tone="err" role="alert">
          {error}
        </Notice>
      ) : null}

      <div className="-ml-2.5 flex">
        <Segmented label="Server sections" look="tabs" value={tab} options={tabs} onChange={setTab} />
      </div>

      <div role="tabpanel" className="grid grid-cols-[minmax(0,1fr)] gap-6">
        {/* Stays mounted so switching tabs does not sync usage again. */}
        <div className={tab === "overview" ? "contents" : "hidden"}>
            {ready && (waiting.length > 0 || git === false) ? (
              <Notice
                tone="muted"
                action={
                  waiting.length ? (
                    <Button size="sm" disabled={busy} onClick={act("all", () => onCopyKeys(waiting.map((row) => row.id)))}>
                      {working("all") ? "Copying…" : waiting.length === 1 ? "Copy key" : "Copy keys"}
                    </Button>
                  ) : windows ? undefined : (
                    <Button size="sm" disabled={busy} onClick={act("git", onInstallGit)}>
                      {working("git") ? "Installing…" : "Install git"}
                    </Button>
                  )
                }
              >
                {waiting.length
                  ? `${listOf(waiting.map((row) => row.label))} ${waiting.length === 1 ? "is" : "are"} set up on ${thisComputer()}, but not here.`
                  : windows
                    ? `Git is not installed on this server. ${WINDOWS_GIT_NOTE}`
                    : "Git is not installed on this server."}
              </Notice>
            ) : null}
            {host?.latest && !unreachable ? (
              <HostStats key={row.id} host={host} sample={host.latest} storage={storage} />
            ) : ready && hostPending ? (
              <HostStatsSkeleton />
            ) : null}
            <ProjectList
              shown={tab === "overview"}
              projects={projects}
              loading={projectsLoading && !unreachable}
              unreachable={unreachable}
              openingPath={openingPath}
              busy={busy}
              onOpen={onOpenProject}
            />
            <ServerUsage serverId={row.id} mountPaths={mountPaths} />
        </div>

        {tab === "tools" ? (
          <>
            <Section
              title="Provider keys"
              aside={
                online && waiting.length > 1 ? (
                  <Button size="sm" disabled={busy} onClick={act("all", () => onCopyKeys(waiting.map((row) => row.id)))}>
                    {working("all") ? "Copying…" : "Copy all missing"}
                  </Button>
                ) : null
              }
            >
              <Card>
                {PROVIDERS.map((provider) => {
                  const state = keyState(Boolean(keys?.[provider.id]), keyHere(localKeys, provider.id), keys != null, localKeys[provider.id] != null);
                  const action = online ? state.action : null;
                  const cli = clis?.find((item) => item.id === provider.id) ?? null;
                  const updating = updatingCli === provider.id;
                  const extra = cliLine(cli);
                  return (
                    <Item
                      key={provider.id}
                      icon={<ProviderMark provider={provider} />}
                      title={provider.label}
                      detail={
                        <>
                          <span className={toneText(state.tone)}>{state.text}</span>
                          {extra ? ` · ${extra}` : ""}
                        </>
                      }
                    >
                      {online && cli?.update ? (
                        <Button
                          size="sm"
                          variant="primary"
                          className="shrink-0"
                          disabled={busy || Boolean(updatingCli)}
                          title={`Install ${cli.update} on this server`}
                          onClick={() => onUpdateCli(provider.id)}
                        >
                          {updating ? "Updating…" : "Update CLI"}
                        </Button>
                      ) : null}
                      {action ? (
                        <Button
                          size="sm"
                          variant={action === "replace" ? "toolbar" : "default"}
                          className={cn("shrink-0", action === "replace" && "text-muted!")}
                          disabled={busy}
                          title={`Send the key saved on ${thisComputer()}`}
                          onClick={act(provider.id, () => onCopyKeys([provider.id]))}
                        >
                          {working(provider.id) ? "Copying…" : action === "replace" ? "Replace" : "Copy"}
                        </Button>
                      ) : null}
                    </Item>
                  );
                })}
              </Card>
            </Section>
            <Section title="Tools">
              <Card>
                <Item
                  icon={<Tile icon="arrow.triangle.branch" />}
                  title="Git"
                  detail={
                    unreachable ? (
                      "Unavailable while offline"
                    ) : git === "checking" ? (
                      "Checking…"
                    ) : git ? (
                      <span className="text-ok">Installed</span>
                    ) : windows ? (
                      WINDOWS_GIT_NOTE
                    ) : (
                      "Needed to clone and commit on this server."
                    )
                  }
                >
                  {online && git === false ? (
                    <Button
                      size="sm"
                      className="shrink-0"
                      disabled={busy || windows}
                      title={windows ? WINDOWS_GIT_NOTE : undefined}
                      onClick={act("git", onInstallGit)}
                    >
                      {working("git") ? "Installing…" : "Install git"}
                    </Button>
                  ) : null}
                </Item>
                {windows ? <GithubTokenRow key={row.id} serverId={row.id} online={Boolean(online)} /> : null}
                <div>
                  <Item
                    icon={<Tile icon="rectangle.stack" />}
                    title="MCP servers and skills"
                    detail={`Sends the ones set up on ${thisComputer()}.${windows ? ` ${WINDOWS_SYNC_NOTE}` : ""}`}
                  >
                    <Button size="sm" className="shrink-0" disabled={busy || !online} onClick={act("sync", onSyncCapabilities)}>
                      {working("sync") ? "Syncing…" : "Sync"}
                    </Button>
                  </Item>
                  {online && localMcp.some((item) => item.transport === "http") ? (
                    <div className="pr-3.5 pb-3 pl-[58px]">
                      <McpLoginSelect value={mcpName} servers={localMcp} disabled={busy} onChange={onMcpName} />
                    </div>
                  ) : null}
                </div>
              </Card>
            </Section>
          </>
        ) : null}

        {tab === "connection" ? (
          <>
            <Section
              title="Connection"
              aside={
                <Button size="sm" disabled={busy || copying} onClick={onMove}>
                  Change address or login
                </Button>
              }
            >
              <Card>
                <Line label="Address">
                  <span className="truncate font-mono select-text">{hostLabel(row)}</span>
                  <Tag>{machineKind(row.host).place}</Tag>
                </Line>
                <Line label="SSH user" mono>
                  {row.user}
                </Line>
                <Line label="Pairing">
                  <Tag tone={row.paired ? "ok" : "warn"}>{row.paired ? "Paired" : "Not paired"}</Tag>
                </Line>
              </Card>
              <p className="m-0 px-0.5 text-[12px] leading-relaxed text-muted">
                Changing the address keeps every project and chat attached to this server.
              </p>
            </Section>
            <Section title="About">
              <Card>
                <Line label="Version">{version}</Line>
                <Line label="Program" mono>
                  <span className="truncate select-text" title={known?.path || undefined}>
                    {known?.path || "~/.twanagent/bin/twanagent-server"}
                  </span>
                </Line>
                <Line label="Storage">
                  {storage
                    ? `${formatBytes(storage.bytes)}, ${formatBytes(storage.conversation_bytes)} in conversations`
                    : unreachable
                      ? "Unavailable"
                      : "Checking…"}
                </Line>
                <Line label="Added">{addedOn(row.installed_at)}</Line>
              </Card>
            </Section>
            <DangerZone busy={busy || copying} unreachable={unreachable} onRotate={onRotate} onWipe={onWipe} onRemove={onRemove} />
          </>
        ) : null}
      </div>
    </div>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="m-0 px-3.5 py-5 text-center text-[12px] leading-relaxed text-muted">{children}</p>;
}

function ProjectList({
  shown: visible,
  projects,
  loading,
  unreachable,
  openingPath,
  busy,
  onOpen,
}: {
  shown: boolean;
  projects: ServerProject[];
  loading: boolean;
  unreachable: boolean;
  openingPath: string | null;
  busy: boolean;
  onOpen: (project: ServerProject) => void;
}) {
  const [query, setQuery] = useState("");
  const filter = useRef<HTMLInputElement>(null);
  useInnerEscape(filter, visible && Boolean(query) && projects.length > 5, () => setQuery(""));
  const needle = query.trim().toLowerCase();
  const shown = needle
    ? projects.filter(
        (project) => project.name.toLowerCase().includes(needle) || project.remote_path.toLowerCase().includes(needle),
      )
    : projects;
  return (
    <Section
      title={projects.length ? `Projects · ${projects.length}` : "Projects"}
      aside={
        projects.length > 5 ? (
          <div className="relative w-48">
            <Symbol
              name="magnifyingglass"
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted"
            />
            <input
              ref={filter}
              value={query}
              onChange={(ev) => setQuery(ev.target.value)}
              placeholder="Filter projects"
              aria-label="Filter projects"
              className={searchFieldClass}
            />
          </div>
        ) : null
      }
    >
      <Card className={shown.length > 6 ? "max-h-96 overflow-y-auto!" : undefined}>
        {loading && projects.length === 0 ? (
          <div className="flex items-center justify-center gap-2 px-3.5 py-5 text-[12px] text-muted">
            <GridLoader size={12} label="Loading projects" />
            Looking on the server…
          </div>
        ) : projects.length === 0 ? (
          <Empty>
            {unreachable
              ? "Projects show up once the server is back online."
              : "No projects on this server yet. Add one from the folder picker and choose this server."}
          </Empty>
        ) : shown.length === 0 ? (
          <Empty>No project matches “{query.trim()}”.</Empty>
        ) : (
          shown.map((project) => {
            const opening = openingPath === project.remote_path;
            return (
              <button
                key={project.remote_path}
                type="button"
                disabled={busy || Boolean(openingPath)}
                onClick={() => onOpen(project)}
                className={cn("group flex w-full items-center gap-3 px-3.5 py-2.5", rowPress, !opening && "disabled:opacity-60")}
              >
                <Tile icon="folder.fill" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] leading-[1.35] text-ink">{project.name}</span>
                  <span className="block truncate font-mono text-[11px] leading-[1.6] text-muted" title={project.remote_path}>
                    {project.remote_path}
                  </span>
                </span>
                {project.saved ? <Tag>On {thisComputer()}</Tag> : null}
                {opening ? (
                  <GridLoader size={12} label="Opening" />
                ) : (
                  <Symbol name="chevron.right" className="size-3.5 text-muted transition-transform group-hover:translate-x-0.5" />
                )}
              </button>
            );
          })
        )}
      </Card>
    </Section>
  );
}

const USAGE_RANGES: { id: string; range: UsageRange; label: string }[] = [
  { id: "24h", range: "24h", label: "24h" },
  { id: "7", range: 7, label: "7d" },
  { id: "30", range: 30, label: "30d" },
  { id: "90", range: 90, label: "90d" },
];

function ServerUsage({ serverId, mountPaths }: { serverId: string; mountPaths: string[] }) {
  const [range, setRange] = useState<UsageRange>(30);
  const [events, setEvents] = useState<UsageEvent[] | null>(null);
  useEffect(() => {
    let gone = false;
    setEvents(null);
    const since = new Date(rangeStartMs(90)).toISOString();
    void api
      .usageSync()
      .catch(() => 0)
      .then(() => api.usageList(since))
      .then((rows) => {
        if (!gone) setEvents(rows);
      })
      .catch(() => {
        if (!gone) setEvents([]);
      });
    return () => {
      gone = true;
    };
  }, [serverId]);
  const totals = useMemo(
    () => (events ? serverUsage(events, mountPaths, range) : null),
    [events, mountPaths, range],
  );
  const empty = events != null && (totals?.tokens ?? 0) <= 0;
  return (
    <Section
      title="Usage"
      aside={
        mountPaths.length ? (
          <Segmented
            label="Usage range"
            look="flat"
            value={String(range)}
            options={USAGE_RANGES}
            onChange={(id) => setRange(USAGE_RANGES.find((item) => item.id === id)?.range ?? 30)}
          />
        ) : null
      }
    >
      <Card>
        {mountPaths.length ? (
          <div className="grid grid-cols-2 divide-x divide-ink/[0.06]">
            <Stat label="Tokens" value={totals ? formatTokenCount(totals.tokens) : null} />
            <Stat label="Estimated spend" value={totals ? formatUsd(totals.usd) : null} />
          </div>
        ) : null}
        {mountPaths.length === 0 ? (
          <Empty>Open a project on this server and its usage will show up here.</Empty>
        ) : empty ? (
          <p className="m-0 px-3.5 py-2.5 text-[12px] leading-relaxed text-muted">No usage in {rangePhrase(range)}.</p>
        ) : null}
      </Card>
    </Section>
  );
}

function Stat({ label, value }: { label: string; value: string | null }) {
  return (
    <div className="px-4 py-3.5">
      <div className="text-[12px] text-muted">{label}</div>
      {value == null ? (
        <div className="my-1.5 h-5 w-20 animate-pulse rounded-[6px] bg-ink/[0.07]" />
      ) : (
        <div className="mt-1 text-[20px] leading-7 font-semibold tracking-[-0.02em] text-ink tabular-nums">{value}</div>
      )}
    </div>
  );
}

function keyState(
  onServer: boolean,
  here: boolean,
  serverKnown: boolean,
  localKnown: boolean,
): { text: string; tone: "ok" | "warn" | "muted"; action: "copy" | "replace" | null } {
  const local = thisComputer();
  if (!serverKnown && !localKnown) return { text: "Checking…", tone: "muted", action: null };
  if (!serverKnown) return { text: here ? `Saved on ${local}` : `No key on ${local}`, tone: "muted", action: null };
  if (onServer) return { text: "On this server", tone: "ok", action: here ? "replace" : null };
  if (here) return { text: `Only on ${local}`, tone: "warn", action: "copy" };
  return { text: `No key on ${local}`, tone: "muted", action: null };
}

function cliLine(cli: ServerCli | null): string {
  if (!cli) return "";
  if (!cli.installed) return "CLI not installed";
  if (cli.update) return `CLI ${cli.version}, ${cli.update} is ready`;
  return cli.version ? `CLI ${cli.version}` : "CLI installed";
}

function DangerZone({
  busy,
  unreachable,
  onRotate,
  onWipe,
  onRemove,
}: {
  busy: boolean;
  unreachable: boolean;
  onRotate: () => void;
  onWipe: () => void;
  onRemove: () => void;
}) {
  const [armed, setArmed] = useState<string | null>(null);
  const choice = useRef<HTMLSpanElement>(null);
  useInnerEscape(choice, armed != null, () => setArmed(null));
  const rows = [
    { id: "rotate", title: "Rotate token", text: `Signs every other computer out. ${ThisComputer()} stays paired.`, confirm: "Rotate", off: unreachable, run: onRotate },
    { id: "wipe", title: "Sign everyone out", text: `Deletes the login and mobile access on the machine and removes this server from ${thisComputer()}.`, confirm: "Sign out", off: unreachable, run: onWipe },
    { id: "remove", title: "Remove server", text: `Forgets this server on ${thisComputer()} and turns off your mobile access to it. The machine and its login stay.`, confirm: "Remove", off: false, run: onRemove },
  ];
  return (
    <Section title="Danger zone">
      <Card>
        {rows.map((row) => (
          <Item key={row.id} title={row.title} detail={armed === row.id ? "This takes effect immediately." : row.text}>
            {armed === row.id ? (
              <span ref={choice} className="flex shrink-0 items-center gap-1.5">
                <Button size="sm" autoFocus disabled={busy} onClick={() => setArmed(null)}>
                  Cancel
                </Button>
                <Button
                  size="sm"
                  variant="danger-fill"
                  disabled={busy || row.off}
                  onClick={() => {
                    setArmed(null);
                    row.run();
                  }}
                >
                  {row.confirm}
                </Button>
              </span>
            ) : (
              <Button size="sm" className="shrink-0" variant="danger" disabled={busy || row.off} onClick={() => setArmed(row.id)}>
                {row.confirm}
              </Button>
            )}
          </Item>
        ))}
      </Card>
    </Section>
  );
}
