import { useSyncExternalStore } from "react";
import { ActivityStatus } from "../../components/ChatTranscript";
import { CaptainChannel } from "../../components/CaptainChannel";
import { captainActivityLabel } from "../../lib/captain";
import { loadCaptainProfiles, subscribeCaptainProfiles } from "../../lib/captain-profile";
import { conversationActivityLabel, type ChatMessage } from "../../lib/core";
import { useLiveStream } from "../../lib/live-stream";

/** Captain chat. The feed is the channel. The status line speaks as the captain. */
export function CaptainLive({
  messages,
  shell,
  chatId = "",
  onOpenTeammate,
  onAnswer,
  onShell,
  activeRunning = false,
  activity,
  startedAt = 0,
}: {
  messages: ChatMessage[];
  shell: { chatId: string; command: string } | null;
  onOpenTeammate: (id: string) => void;
  chatId?: string;
  onAnswer: (text: string) => void;
  onShell: (approved: boolean, chatId: string) => void;
  activeRunning?: boolean;
  activity?: Parameters<typeof conversationActivityLabel>[0];
  startedAt?: number;
}) {
  const live = useLiveStream();
  const profiles = useSyncExternalStore(subscribeCaptainProfiles, loadCaptainProfiles, loadCaptainProfiles);
  const name = profiles.find((row) => row.id === chatId)?.name.trim() || "Captain";
  const label = captainActivityLabel(name, conversationActivityLabel(activity ?? live.runningActivity));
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
      {activeRunning && !shell ? (
        <div className="mt-4 pl-12">
          <ActivityStatus label={label} startedAt={startedAt} />
        </div>
      ) : null}
    </>
  );
}
