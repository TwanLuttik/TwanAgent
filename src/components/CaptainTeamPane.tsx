import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { ListSkeleton } from "./Skeleton";
import {
  captainMemberPick,
  channelItems,
  memberNotes,
  subscribeCaptainMember,
  teamMembers,
  withLiveTeam,
  type MemberNote,
  type TeamMember,
  type TeamMemberStatus,
} from "../lib/captain";
import { formatMessageTime } from "../lib/relative-time";
import * as api from "../lib/tauri";
import type { ChatMessage } from "../lib/chat-types";
import { Symbol } from "./Symbol";
import { useCaptains } from "./CaptainWatcher";
import { Failure, MemoryPanel, RoutinesPanel, useCaptainDetail } from "./CaptainSettingsPanels";
import { Segmented } from "./ui";
import { isGlobalCaptainHome, loadCaptainProfiles, type CaptainProfile } from "../lib/captain-profile";
import { captainWorking } from "../lib/captain-settings";
import { captainRecord, serverCaptainTranscript, stopCaptain } from "../lib/captain-store";
import { setCaptainSettingsOpen } from "../lib/create-captain";
import { useMain } from "../views/main/context";

/** The captain's right pane. The team is the list. A member opens their own page. */
export function CaptainTeamPane({
  chatId,
  onShowFiles,
  onCollapse,
  caption,
}: {
  chatId: string;
  onShowFiles: () => void;
  onCollapse?: () => void;
  caption?: ReactNode;
}) {
  const { conversations, messages, runningTurns, workspace, tabHomes } = useMain();
  const pick = useSyncExternalStore(subscribeCaptainMember, captainMemberPick, captainMemberPick);
  const board = useCaptains();
  const [openId, setOpenId] = useState("");
  const [view, setView] = useState<"team" | "routines" | "memory">("team");
  const stored = board.captains.find((row) => row.id === chatId);
  const home: string = stored?.home || tabHomes?.[chatId] || workspace || "";
  const managed = Boolean(home) && !isGlobalCaptainHome(home);
  const title: string = (conversations as { id: string; title?: string }[]).find((row) => row.id === chatId)?.title ?? "";
  const { detail, error } = useCaptainDetail(managed ? chatId : "", home, title);
  useEffect(() => {
    if (pick.captainId === chatId && pick.memberId) {
      setOpenId(pick.memberId);
      setView("team");
    }
  }, [pick, chatId]);
  const live = board.members.filter((row) => row.captain_id === chatId);
  const waiting = new Set(board.approvals.filter((row) => row.captain_id === chatId).map((row) => row.member_id));
  const members = withLiveTeam(
    teamMembers(
      conversations as Parameters<typeof teamMembers>[0],
      chatId,
      channelItems(messages),
      new Set(Object.keys(runningTurns ?? {})),
    ),
    live,
    waiting,
  );
  const open = members.find((member) => member.id === openId) ?? null;
  const openSettings = () => {
    const profile: CaptainProfile = loadCaptainProfiles().find((row) => row.id === chatId) ?? {
      id: chatId,
      name: title || "Captain",
      project: managed ? home : "",
      avatar: "wave",
      color: "blue",
      seed: 0,
    };
    setCaptainSettingsOpen({ ...profile });
  };
  const job = detail?.captain.settings.job ?? "";
  return (
    <aside className="absolute inset-0 flex h-full min-h-0 w-full flex-col overflow-hidden bg-transparent">
      <div className="flex h-11 shrink-0 items-center gap-1.5 pr-2" data-tauri-drag-region>
        {open ? (
          <button
            type="button"
            onClick={() => setOpenId("")}
            className="ml-1.5 flex h-7 cursor-pointer items-center gap-1 rounded-[7px] px-2 text-[13px] font-medium text-ink hover:bg-wash"
          >
            <Symbol name="chevron.left" className="size-3" />
            Team
          </button>
        ) : (
          managed ? (
            <span className="ml-2 flex min-w-0">
              <Segmented
                label="Captain panel"
                value={view}
                onChange={setView}
                options={[
                  { id: "team", label: "Team" },
                  { id: "routines", label: "Routines" },
                  { id: "memory", label: "Memory" },
                ]}
              />
            </span>
          ) : (
            <span className="px-3 text-[13px] font-medium text-ink">Team</span>
          )
        )}
        <span className="min-w-0 flex-1" data-tauri-drag-region />
        <button
          type="button"
          aria-label="Captain settings"
          title="Captain settings"
          onClick={openSettings}
          className="flex size-7 cursor-pointer items-center justify-center rounded-[7px] text-muted hover:bg-wash hover:text-ink"
        >
          <Symbol name="gearshape" className="size-3.5" weight="regular" />
        </button>
        <button
          type="button"
          aria-label="Show files"
          title="Show files"
          onClick={onShowFiles}
          className="flex size-7 cursor-pointer items-center justify-center rounded-[7px] text-muted hover:bg-wash hover:text-ink"
        >
          <Symbol name="pane.files" className="size-3.5" weight="regular" />
        </button>
        {onCollapse ? (
          <button
            type="button"
            aria-label="Hide sidebar"
            title="Hide sidebar"
            onClick={onCollapse}
            className="flex size-7 cursor-pointer items-center justify-center rounded-[7px] text-muted hover:bg-wash hover:text-ink"
          >
            <Symbol name="sidebar.right" className="size-3.5" weight="regular" />
          </button>
        ) : null}
        {caption}
      </div>
      <div className="relative flex min-h-0 flex-1 rounded-tl-[12px] rounded-tr-[12px] border border-line/35 bg-canvas">
        <div className="min-h-0 min-w-0 flex-1 overflow-auto rounded-tl-[11px] rounded-tr-[11px]">
          {open ? (
            <MemberDetail
              member={open}
              captainId={chatId}
              workspace={home}
              onStop={live.some((row) => row.id === open.id) ? () => void stopCaptain(chatId, open.id).catch(() => undefined) : undefined}
            />
          ) : managed && view !== "team" ? (
            <div key={`${chatId}-${view}`} className="p-3">
              {error ? (
                <Failure text={error} />
              ) : !detail ? (
                <ListSkeleton label="Loading" className="py-1" />
              ) : view === "routines" ? (
                <RoutinesPanel id={chatId} routines={detail.routines} remote={detail.captain.remote} />
              ) : (
                <MemoryPanel id={chatId} memories={detail.memories} />
              )}
            </div>
          ) : (
            <>
              {detail ? (
                <button
                  type="button"
                  onClick={openSettings}
                  className="m-2 mb-0 block w-[calc(100%-1rem)] cursor-pointer rounded-[8px] px-2 py-2 text-left hover:bg-wash"
                >
                  <span className="block text-[11px] font-medium tracking-wide text-muted uppercase">Job</span>
                  <span className={`mt-1 line-clamp-3 text-[13px] leading-snug ${job ? "text-ink" : "text-muted"}`}>
                    {job || "Give this captain a standing job."}
                  </span>
                </button>
              ) : null}
              {captainWorking(board, chatId) ? (
                <div className="flex items-center justify-between px-4 pt-2 text-[12px] text-muted">
                  <span>Working now</span>
                  <button type="button" className="cursor-pointer font-medium hover:text-err" onClick={() => void stopCaptain(chatId).catch(() => undefined)}>
                    Stop all
                  </button>
                </div>
              ) : null}
              <TeamList members={members} onOpen={setOpenId} />
            </>
          )}
        </div>
      </div>
    </aside>
  );
}

function TeamList({ members, onOpen }: { members: TeamMember[]; onOpen: (id: string) => void }) {
  if (!members.length) {
    return (
      <p className="m-0 px-4 py-6 text-[13px] leading-relaxed text-muted">
        No one is on the team yet. Ask the captain to send a scout, a builder, or a reviewer.
      </p>
    );
  }
  return (
    <ul className="m-0 list-none p-2">
      {members.map((member) => (
        <li key={member.id}>
          <button
            type="button"
            onClick={() => onOpen(member.id)}
            className="flex w-full cursor-pointer items-start gap-2.5 rounded-[8px] px-2 py-2 text-left hover:bg-wash"
          >
            <Mark member={member} />
            <span className="min-w-0 flex-1">
              <span className="flex items-baseline gap-2">
                <span className="truncate text-[13px] font-medium text-ink">{member.name}</span>
                <Status status={member.status} />
              </span>
              <span className="mt-0.5 block truncate text-[12px] text-muted">
                {member.preview || member.roleLabel}
              </span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function MemberDetail({ member, captainId, workspace, onStop }: { member: TeamMember; captainId: string; workspace: string; onStop?: () => void }) {
  const [task, setTask] = useState("");
  const [notes, setNotes] = useState<MemberNote[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    let cancel = false;
    setError("");
    const load: Promise<{ messages: unknown[] }> = captainRecord(captainId)?.remote
      ? serverCaptainTranscript<ChatMessage>(captainId, workspace, member.id).then((messages) => ({ messages }))
      : api.getConversation(workspace, member.id);
    load
      .then((row) => {
        if (cancel) return;
        const read = memberNotes((row.messages ?? []) as ChatMessage[]);
        setTask(read.task);
        setNotes(read.notes);
      })
      .catch((err: unknown) => {
        if (cancel || member.preview) return;
        setError(err instanceof Error ? err.message : "Couldn't load this member.");
      });
    return () => {
      cancel = true;
    };
  }, [workspace, captainId, member.id, member.updatedAt, member.status, member.preview]);
  const started = stampLabel(member.createdAt);
  return (
    <div className="px-4 py-4">
      <div className="flex items-start gap-2.5">
        <Mark member={member} />
        <div className="min-w-0">
          <h2 className="m-0 truncate text-[15px] font-semibold text-ink">{member.name}</h2>
          <p className="m-0 mt-1 text-[12px] text-muted">{member.roleLabel}</p>
        </div>
        {onStop ? (
          <button type="button" onClick={onStop} className="ml-auto cursor-pointer text-[12px] font-medium text-muted hover:text-err">
            Stop
          </button>
        ) : null}
      </div>
      <dl className="mt-4 grid grid-cols-[88px_minmax(0,1fr)] gap-y-2 text-[13px]">
        <Detail label="Status" value={<Status status={member.status} />} />
        {started ? <Detail label="Started" value={started} /> : null}
        {member.model ? <Detail label="Model" value={member.model} /> : null}
      </dl>
      <section className="mt-5">
        <h3 className="m-0 text-[11px] font-medium tracking-wide text-muted uppercase">Task</h3>
        <p className="m-0 mt-1.5 text-[13px] leading-relaxed whitespace-pre-wrap text-ink">
          {task || member.preview || "No task yet."}
        </p>
      </section>
      {error ? <p className="m-0 mt-4 text-[12px] text-err">{error}</p> : null}
      {notes.length ? (
        <section className="mt-5">
          <h3 className="m-0 text-[11px] font-medium tracking-wide text-muted uppercase">Work</h3>
          <ul className="m-0 mt-2 list-none p-0">
            {notes.map((note, index) => (
              <li
                key={`${note.kind}-${index}`}
                className={`py-1.5 text-[13px] leading-relaxed whitespace-pre-wrap ${
                  note.kind === "tool" ? "font-mono text-[12px] text-muted" : "text-ink"
                }`}
              >
                {note.text}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

function Detail({ label, value }: { label: string; value: ReactNode }) {
  return (
    <>
      <dt className="text-muted">{label}</dt>
      <dd className="m-0 min-w-0 truncate text-ink">{value}</dd>
    </>
  );
}

function Mark({ member }: { member: TeamMember }) {
  const face = memberFace(member.role || member.roleLabel);
  return (
    <span
      className={`flex size-6 shrink-0 items-center justify-center rounded-[6px] text-[12px] leading-none font-semibold ${face.className}`}
    >
      {face.letter}
    </span>
  );
}

function memberFace(role: string): { letter: string; className: string } {
  const name = role.trim().toLowerCase();
  if (name === "scout") return { letter: "S", className: "bg-ok/15 text-ok" };
  if (name === "builder") return { letter: "B", className: "bg-warn/15 text-warn" };
  if (name === "reviewer") return { letter: "R", className: "bg-accent/15 text-accent" };
  return { letter: role.trim().slice(0, 1).toUpperCase() || "T", className: "bg-inset text-ink" };
}

function Status({ status }: { status: TeamMemberStatus }) {
  const tone =
    status === "needs you" ? "text-warn" : status === "stopped" ? "text-err" : status === "done" ? "text-ok" : "text-muted";
  const label = status === "waiting" ? "waiting" : status;
  return <span className={`shrink-0 text-[12px] ${tone}`}>{label}</span>;
}

function stampLabel(iso: string): string {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "";
  const time = formatMessageTime(iso);
  const date = new Date(then);
  if (date.toDateString() === new Date().toDateString()) return time;
  return `${date.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`.trim();
}
