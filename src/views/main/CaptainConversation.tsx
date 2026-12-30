import { useSyncExternalStore } from "react";
import { ActivityStatus } from "../../components/ChatTranscript";
import { CaptainChannel } from "../../components/CaptainChannel";
import { useCaptains } from "../../components/CaptainWatcher";
import { stopCaptain } from "../../lib/captain-store";
import { captainActivityLabel } from "../../lib/captain";
import { loadCaptainProfiles, subscribeCaptainProfiles } from "../../lib/captain-profile";
import { conversationActivityLabel, type ChatMessage } from "../../lib/core";
import { LIVE_CHANNEL, useLiveLayout } from "../../lib/live-stream";
import { useTurnActivity } from "../../hooks/useLiveTurns";
import type { RunningTurn } from "../../lib/turn";

/** Captain chat. The feed is the channel. The status line speaks as the captain. */
export function CaptainLive({
  messages,
  shell,
  chatId = "",
  onOpenTeammate,
  onAnswer,
  onShell,
  activeRunning = false,
  turns,
  startedAt = 0,
}: {
  messages: ChatMessage[];
  shell: { chatId: string; command: string } | null;
  onOpenTeammate: (id: string) => void;
  chatId?: string;
  onAnswer: (text: string) => void;
  onShell: (approved: boolean, chatId: string) => void;
  activeRunning?: boolean;
  turns?: Readonly<Record<string, RunningTurn>>;
  startedAt?: number;
}) {
  const live = useLiveLayout(LIVE_CHANNEL);
  const activity = useTurnActivity(turns, chatId);
  const profiles = useSyncExternalStore(subscribeCaptainProfiles, loadCaptainProfiles, loadCaptainProfiles);
  const name = profiles.find((row) => row.id === chatId)?.name.trim() || "Captain";
  const label = captainActivityLabel(name, conversationActivityLabel(activity ?? live.runningActivity));
  const board = useCaptains();
  const row = board.captains.find((captain) => captain.id === chatId);
  const members = board.members.filter((member) => member.captain_id === chatId);
  const waiting = board.approvals.some((approval) => approval.captain_id === chatId);
  const working = activeRunning || Boolean(row?.busy);
  const status = working
    ? label
    : `${members.map((member) => member.name).join(" and ")} ${members.length === 1 ? "is" : "are"} working`;
  return (
    <>
      <CaptainChannel
        messages={messages}
        streamText={live.streamText}
        shell={shell}
        chatId={chatId}
        onOpenTeammate={onOpenTeammate}
        onAnswer={onAnswer}
        onShell={onShell}
      />
      {!shell && (working || members.length > 0) ? (
        <div className="mt-4 flex items-center gap-3 pl-12">
          {waiting ? null : (
            <ActivityStatus
              label={status}
              startedAt={activeRunning ? startedAt : working ? 0 : members[0].started_at}
            />
          )}
          {row && (!activeRunning || members.length > 0 || waiting) ? (
            <button
              type="button"
              className={`cursor-pointer text-[12px] font-medium text-muted hover:text-err ${waiting ? "" : "mb-3"}`}
              onClick={() => void stopCaptain(chatId).catch(() => undefined)}
            >
              Stop all
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
