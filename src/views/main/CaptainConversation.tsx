import { memo, useCallback } from "react";
import { CaptainChannel, CaptainWorking, captainWorkingLabel, useCaptainFeed, useCaptainProfile } from "../../components/CaptainChannel";
import { useCaptainSelect } from "../../hooks/useCaptainSelect";
import type { FeedSteps } from "../../lib/captain-timeline";
import { stopCaptain } from "../../lib/captain-store";
import { conversationActivityLabel, type ChatMessage } from "../../lib/core";
import { LIVE_CHANNEL, useLiveActivity, useLiveWriting } from "../../lib/live-stream";
import { useTurnActivity, useTurnStepAt } from "../../hooks/useLiveTurns";
import type { RunningTurn } from "../../lib/turn";

type Turns = Readonly<Record<string, RunningTurn>>;

/** Captain chat. The feed is the channel. The status line speaks as the captain. */
export const CaptainLive = memo(function CaptainLive({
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
  idle = false,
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
  turns?: Turns;
  startedAt?: number;
  /** A pane without focus. Only the feed shows, and it stays mounted when focus moves. */
  idle?: boolean;
}) {
  const known = useCaptainSelect((board) => board.captains.some((captain) => captain.id === chatId));
  const busy = useCaptainSelect((board) => Boolean(board.captains.find((captain) => captain.id === chatId)?.busy));
  const members = useCaptainSelect((board) => board.members.reduce((n, member) => n + (member.captain_id === chatId ? 1 : 0), 0));
  const waiting = useCaptainSelect((board) => board.approvals.some((approval) => approval.captain_id === chatId));
  const working = !idle && (activeRunning || busy);
  const feed = useCaptainFeed(messages);
  const canStop = known && (!activeRunning || members > 0 || waiting);
  const stop = useCallback(() => void stopCaptain(chatId).catch(() => undefined), [chatId]);
  return (
    <>
      <CaptainChannel
        messages={messages}
        feed={feed}
        running={working}
        shell={shell}
        chatId={chatId}
        title={title}
        home={home}
        onOpenTeammate={onOpenTeammate}
        onAnswer={onAnswer}
        onShell={onShell}
      />
      {!idle && !shell && (working || members > 1) && (!waiting || canStop) ? (
        <Status
          chatId={chatId}
          title={title}
          // Each member's card shows its own progress and stop button.
          quiet={waiting || !working}
          turns={turns}
          steps={feed.trailing}
          activeRunning={activeRunning}
          startedAt={activeRunning ? startedAt : 0}
          onStop={canStop ? stop : undefined}
        />
      ) : null}
    </>
  );
});

/** Follows the turn's activity, so a new step doesn't render the feed. */
const Status = memo(function Status({
  chatId,
  title,
  quiet,
  turns,
  steps,
  activeRunning,
  startedAt,
  onStop,
}: {
  chatId: string;
  title: string;
  quiet: boolean;
  turns?: Turns;
  steps: FeedSteps | null;
  activeRunning: boolean;
  startedAt: number;
  onStop?: () => void;
}) {
  const liveActivity = useLiveActivity(LIVE_CHANNEL);
  const writing = useLiveWriting(LIVE_CHANNEL);
  const activity = useTurnActivity(turns, chatId);
  const stepAt = useTurnStepAt(turns, chatId);
  const profile = useCaptainProfile(chatId, title);
  const label = quiet ? "" : captainWorkingLabel(profile, conversationActivityLabel(activity ?? liveActivity), writing);
  return <CaptainWorking chatId={chatId} label={label} steps={steps} startedAt={startedAt} stepAt={activeRunning ? stepAt : 0} onStop={onStop} />;
});
