import { CaptainChannel, CaptainWorking, captainWorkingLabel, useCaptainProfile } from "../../components/CaptainChannel";
import { useCaptains } from "../../components/CaptainWatcher";
import { stopCaptain } from "../../lib/captain-store";
import { conversationActivityLabel, type ChatMessage } from "../../lib/core";
import { LIVE_CHANNEL, useLiveLayout } from "../../lib/live-stream";
import { useTurnActivity, useTurnStepAt } from "../../hooks/useLiveTurns";
import type { RunningTurn } from "../../lib/turn";

/** Captain chat. The feed is the channel. The status line speaks as the captain. */
export function CaptainLive({
  messages,
  shell,
  chatId = "",
  title = "",
  home = "",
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
  title?: string;
  home?: string;
  onAnswer: (text: string) => void;
  onShell: (approved: boolean, chatId: string) => void;
  activeRunning?: boolean;
  turns?: Readonly<Record<string, RunningTurn>>;
  startedAt?: number;
}) {
  const live = useLiveLayout(LIVE_CHANNEL);
  const activity = useTurnActivity(turns, chatId);
  const stepAt = useTurnStepAt(turns, chatId);
  const profile = useCaptainProfile(chatId, title);
  const label = captainWorkingLabel(profile, conversationActivityLabel(activity ?? live.runningActivity));
  const board = useCaptains();
  const row = board.captains.find((captain) => captain.id === chatId);
  const members = board.members.filter((member) => member.captain_id === chatId);
  const waiting = board.approvals.some((approval) => approval.captain_id === chatId);
  const working = activeRunning || Boolean(row?.busy);
  const status = working
    ? label
    : `${members.map((member) => member.name).join(" and ")} ${members.length === 1 ? "is" : "are"} working`;
  const canStop = Boolean(row) && (!activeRunning || members.length > 0 || waiting);
  return (
    <>
      <CaptainChannel
        messages={messages}
        streamText={live.streamText}
        shell={shell}
        chatId={chatId}
        title={title}
        home={home}
        onOpenTeammate={onOpenTeammate}
        onAnswer={onAnswer}
        onShell={onShell}
      />
      {!shell && (working || members.length > 0) && (!waiting || canStop) ? (
        <CaptainWorking
          chatId={chatId}
          label={waiting ? "" : status}
          startedAt={activeRunning ? startedAt : working ? 0 : members[0]?.started_at}
          stepAt={activeRunning ? stepAt : 0}
          onStop={canStop ? () => void stopCaptain(chatId).catch(() => undefined) : undefined}
        />
      ) : null}
    </>
  );
}
