import { memo, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { useChatCredentialPrompts } from "../../hooks/useCredentials";
import { focusComposer } from "../../lib/captain-reply";
import { cn } from "../../lib/cn";
import { setTerminalPrivate, terminalPrivate } from "../../lib/credential-store";
import {
  accessHint,
  credentialValueError,
  linkHost,
  projectLabel,
  promptTitle,
  type AccessChoice,
  type CredentialPrompt,
  type KeepChoice,
  type PromptAnswer,
} from "../../lib/credentials";
import { answerCredentialPrompt, openUrl } from "../../lib/tauri";
import { Fold } from "../CommandRunPill";
import { PopChoice, PopMenu } from "../composer/PopMenu";
import { Symbol } from "../Symbol";
import { Button, IconButton } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { chipStateClass, composerChipClass, composerShellClass, controlTransition, focusRing } from "../ui/styles";
import { PromptTerminal } from "./PromptTerminal";
import { SecretInput } from "./SecretInput";

type Answer = (answer: PromptAnswer) => Promise<void>;

/** What one chat's agent needs from the user: a credential, permission to use one, or a hand in the terminal. */
export const CredentialDock = memo(function CredentialDock({ chatId }: { chatId: string }) {
  const prompts = useChatCredentialPrompts(chatId);
  // A running terminal stays in front of anything that arrived after it.
  const prompt = prompts.find((row) => row.phase === "running") ?? prompts[0];
  return (
    <Fold key={chatId} open={prompt != null} lift>
      {prompt ? (
        <div className="px-2 pb-2">
          <CredentialCard
            key={prompt.id}
            prompt={prompt}
            waiting={prompts.length - 1}
            onAnswer={async (answer) => {
              await answerCredentialPrompt(prompt.id, answer);
            }}
          />
        </div>
      ) : null}
    </Fold>
  );
});

/** Focus may move here only when it wouldn't take keys meant for something else. */
function focusIsFree(card: HTMLElement | null): boolean {
  const active = document.activeElement;
  if (!card || card.clientWidth === 0) return false;
  if (!active || active === document.body) return true;
  const input = active as HTMLTextAreaElement;
  return input.hasAttribute?.("data-composer-input") && !input.value && Boolean(card.closest("form")?.contains(input));
}

export function CredentialCard({ prompt, waiting = 0, onAnswer }: { prompt: CredentialPrompt; waiting?: number; onAnswer: Answer }) {
  const card = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const running = prompt.phase === "running";
  useEffect(() => setBusy(false), [prompt.phase]);

  const answer: Answer = async (given) => {
    if (given.choice === "private") {
      await onAnswer(given).catch((e) => setError(String(e)));
      return;
    }
    if (busy) return;
    setBusy(true);
    setError("");
    const inside = card.current?.contains(document.activeElement);
    try {
      await onAnswer(given);
      if (inside && !(prompt.kind === "terminal" && given.choice === "allow")) focusComposer(prompt.chat);
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  };

  const title = promptTitle(prompt);
  const body = { prompt, busy, answer, card };
  return (
    <div
      ref={card}
      role="group"
      aria-label={title}
      className={`${composerShellClass} command-card relative`}
      onKeyDown={(event) => {
        // Typing here is not typing in the composer.
        if (!event.metaKey && !event.ctrlKey) event.stopPropagation();
      }}
      onPaste={(event) => event.stopPropagation()}
    >
      <div className="flex min-h-10 items-center gap-2.5 py-2 pr-3 pl-3.5">
        <span className="flex size-4 shrink-0 items-center justify-center text-accent">
          {running ? <Spinner className="size-3.5" /> : <Symbol name={prompt.kind === "terminal" ? "terminal" : "key"} className="size-4" />}
        </span>
        <p className="m-0 min-w-0 flex-1 text-[13px] leading-[18px] font-medium break-words text-ink">{title}</p>
        {prompt.who ? <span className="max-w-[30%] shrink-0 truncate text-[11.5px] text-muted">{prompt.who}</span> : null}
        {waiting > 0 ? (
          <span className="shrink-0 rounded-full bg-wash px-1.5 text-[10.5px] leading-[18px] text-muted tabular-nums" title={`${waiting} more waiting`}>
            +{waiting}
          </span>
        ) : null}
      </div>
      {prompt.kind === "enter" ? <EnterBody {...body} /> : prompt.kind === "use" ? <UseBody {...body} /> : <TerminalBody {...body} />}
      {error ? (
        <p role="alert" className="m-0 px-3.5 pb-3 text-[12px] text-err">
          {error}
        </p>
      ) : null}
    </div>
  );
}

type BodyProps = { prompt: CredentialPrompt; busy: boolean; answer: Answer; card: RefObject<HTMLDivElement | null> };

function Reason({ text }: { text: string }) {
  return text ? <p className="m-0 px-3.5 pb-2.5 text-[12.5px] leading-[18px] break-words text-muted">{text}</p> : null;
}

function Actions({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center gap-1.5 px-2.5 py-2.5">{children}</div>;
}

function LinkButton({ url, label }: { url: string; label: string }) {
  return (
    <Button size="sm" variant="toolbar" className="h-7 min-w-0 text-accent" title={url} onClick={() => void openUrl(url)}>
      <span className="truncate text-accent">{label}</span>
      <Symbol name="arrow.up.forward" className="size-3 shrink-0 text-accent" />
    </Button>
  );
}

function Choice<T extends string>({
  label,
  icon,
  value,
  options,
  onChange,
}: {
  label: string;
  icon: string;
  value: T;
  options: { id: T; label: string; detail: string }[];
  onChange: (id: T) => void;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const current = options.find((option) => option.id === value);
  return (
    <>
      <button
        ref={button}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${label}: ${current?.label ?? ""}`}
        title={label}
        onClick={() => setOpen(!open)}
        className={`${composerChipClass} ${chipStateClass(open)} min-w-0`}
      >
        <Symbol name={icon} className="size-3 shrink-0" />
        <span className="max-w-[160px] truncate">{current?.label}</span>
        <Symbol name="chevron.down" className="size-2.5 shrink-0 opacity-70" />
      </button>
      <PopMenu open={open} anchor={button} label={label} width={290} onClose={() => setOpen(false)}>
        {options.map((option) => (
          <PopChoice
            key={option.id}
            label={option.label}
            detail={option.detail}
            selected={option.id === value}
            onPick={() => {
              onChange(option.id);
              setOpen(false);
              button.current?.focus();
            }}
          />
        ))}
      </PopMenu>
    </>
  );
}

const ACCESS: { id: AccessChoice; label: string; detail: string }[] = [
  { id: "ask", label: "Ask each time", detail: accessHint("project", "ask") },
  { id: "chat", label: "Allow in this chat", detail: accessHint("project", "chat") },
  { id: "always", label: "Always allow", detail: accessHint("project", "always") },
];

function EnterBody({ prompt, busy, answer, card }: BodyProps) {
  const [value, setValue] = useState("");
  const [keep, setKeep] = useState<KeepChoice>(prompt.once ? "once" : "project");
  const [access, setAccess] = useState<AccessChoice>("ask");
  const [problem, setProblem] = useState("");
  const field = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focusIsFree(card.current)) field.current?.querySelector("input")?.focus({ preventScroll: true });
  }, [card]);

  const save = () => {
    const wrong = credentialValueError(value);
    setProblem(wrong);
    if (!wrong) void answer({ choice: "save", value, keep, access });
  };
  const host = linkHost(prompt.url);
  const name = prompt.names[0] ?? "";
  const keeps: { id: KeepChoice; label: string; detail: string }[] = [
    { id: "project", label: `Save for ${projectLabel(prompt.project)}`, detail: "Only this project and its worktrees can use it." },
    { id: "all", label: "Save for all projects", detail: "Every project on this computer can use it." },
    { id: "once", label: "Use once", detail: accessHint("once", access) },
  ];

  return (
    <>
      <Reason text={prompt.reason} />
      <div ref={field} className="flex px-2.5">
        <SecretInput
          label={`Value for ${name}`}
          value={value}
          onChange={(next) => {
            setValue(next);
            setProblem("");
          }}
          onEnter={save}
          placeholder={prompt.once ? "Enter the code or value" : "Paste or type the value"}
        />
      </div>
      <p className={cn("m-0 flex items-start gap-1.5 px-3.5 pt-2 text-[11.5px] leading-4", problem ? "text-err" : "text-muted")} role={problem ? "alert" : undefined}>
        {problem ? null : <Symbol name="lock" className="mt-0.5 size-3 shrink-0" />}
        <span>
          {problem ||
            `The agent never sees this value. ${keep === "once" || access !== "ask" ? accessHint(keep, access) : prompt.replace ? "It replaces the saved one." : "It's kept on this computer."}`}
        </span>
      </p>
      <Actions>
        {prompt.once || prompt.replace ? null : <Choice label="Where to keep it" icon="folder" value={keep} options={keeps} onChange={setKeep} />}
        {keep === "once" ? null : <Choice label="Access" icon={access === "always" ? "bolt" : "settings.permissions"} value={access} options={ACCESS} onChange={setAccess} />}
        {host ? <LinkButton url={prompt.url} label={`Get it on ${host}`} /> : null}
        <span className="flex-1" />
        <Button size="sm" variant="toolbar" className="h-7 text-muted hover:text-ink" disabled={busy} onClick={() => void answer({ choice: "deny" })}>
          Cancel
        </Button>
        <Button size="sm" variant="primary" className="px-3" disabled={busy || !value.trim()} onClick={save}>
          {busy ? <Spinner className="size-3" /> : null}
          {keep === "once" ? "Continue" : prompt.replace ? "Replace" : "Save"}
        </Button>
      </Actions>
    </>
  );
}

const well = "mx-1.5 rounded-[calc(13px*var(--ui-radius))] bg-panel py-2.5 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-ink)_6%,transparent)]";

/** The whole command. Nothing the user approves is folded away. */
function FullCommand({ command, folded = false }: { command: string; folded?: boolean }) {
  return (
    <div className="mx-3 flex items-start gap-2">
      <span className="font-mono text-[11.5px] leading-[18px] text-accent select-none" aria-hidden>
        $
      </span>
      <pre
        className={cn(
          "m-0 min-w-0 flex-1 font-mono text-[11.5px] leading-[18px] select-text",
          folded ? "truncate text-muted" : "max-h-[min(180px,24vh)] overflow-y-auto overscroll-contain [overflow-wrap:anywhere] whitespace-pre-wrap text-ink/90",
        )}
      >
        {command}
      </pre>
    </div>
  );
}

function UseBody({ prompt, busy, answer }: BodyProps) {
  return (
    <>
      <Reason text={prompt.reason} />
      <div className={well}>
        <FullCommand command={prompt.command} />
      </div>
      <Actions>
        <span className="min-w-0 flex-1 pl-1 text-[11.5px] leading-4 text-muted">
          {prompt.strict ? "Another captain handed over this work." : "The value goes to this command and is hidden from its output."}
        </span>
        <Button size="sm" variant="toolbar" className="h-7 text-muted hover:text-ink" disabled={busy} onClick={() => void answer({ choice: "deny" })}>
          Deny
        </Button>
        {prompt.strict ? null : (
          <Button size="sm" disabled={busy} title={accessHint("project", "chat")} onClick={() => void answer({ choice: "chat" })}>
            Allow in this chat
          </Button>
        )}
        <Button size="sm" variant="primary" className="px-3" disabled={busy} onClick={() => void answer({ choice: "allow" })}>
          Allow once
        </Button>
      </Actions>
    </>
  );
}

function TerminalBody({ prompt, busy, answer, card }: BodyProps) {
  const [hidden, setHidden] = useState(() => terminalPrivate(prompt.id));
  const [link, setLink] = useState("");
  const running = prompt.phase === "running";

  const toggle = () => {
    setHidden(!hidden);
    setTerminalPrivate(prompt.id, !hidden);
    if (running) void answer({ choice: "private", private: !hidden });
  };
  const start = () => {
    // Close to what the terminal will fit, so the first lines aren't redrawn.
    const width = (card.current?.clientWidth ?? 640) - 50;
    const height = Math.min(240, window.innerHeight * 0.32);
    void answer({ choice: "allow", private: hidden, cols: Math.floor(width / 7.2), rows: Math.floor(height / 15) });
  };

  const privacy = (
    <button
      type="button"
      aria-pressed={hidden}
      onClick={toggle}
      title={hidden ? "The agent only learns whether this worked" : "The agent reads this output when the command ends"}
      className={cn(
        "flex h-7 cursor-pointer items-center gap-1.5 rounded-full px-2 text-[11.5px]",
        hidden ? "bg-wash text-ink" : "text-muted hover:bg-wash hover:text-ink",
        controlTransition,
        focusRing,
      )}
    >
      <Symbol name={hidden ? "eye.slash" : "eye"} className="size-3.5" />
      {hidden ? "Output hidden from agent" : "Agent sees output"}
    </button>
  );

  if (running) {
    const host = linkHost(link);
    return (
      <>
        <div className={well}>
          <div className="border-b border-ink/[0.07] pb-2">
            <FullCommand command={prompt.command.replace(/\s+/g, " ")} folded />
          </div>
          <PromptTerminal id={prompt.id} pty={prompt.pty} onLink={setLink} />
        </div>
        <Actions>
          {privacy}
          <span className="flex-1" />
          {host ? <LinkButton url={link} label={`Open ${host}`} /> : null}
          <IconButton tone="flat" label="Stop command" disabled={busy} className="rounded-full hover:bg-err/15 hover:text-err" onClick={() => void answer({ choice: "stop" })}>
            <Symbol name="stop.fill" className="size-3" />
          </IconButton>
        </Actions>
      </>
    );
  }

  return (
    <>
      <div className={well}>
        <FullCommand command={prompt.command} />
        {prompt.names.length ? (
          <p className="m-0 mx-3 mt-2 flex items-center gap-1.5 border-t border-ink/[0.07] pt-2 text-[11.5px] text-muted">
            <Symbol name="key" className="size-3 shrink-0" />
            <span className="min-w-0 break-words">
              Uses <span className="font-mono text-ink/90">{prompt.names.join(", ")}</span>
            </span>
          </p>
        ) : null}
      </div>
      <Actions>
        {privacy}
        <span className="flex-1" />
        <Button size="sm" variant="toolbar" className="h-7 text-muted hover:text-ink" disabled={busy} onClick={() => void answer({ choice: "deny" })}>
          Skip
        </Button>
        <Button size="sm" variant="primary" className="px-3" disabled={busy} onClick={start}>
          {busy ? <Spinner className="size-3" /> : <Symbol name="play.fill" className="size-2.5" />}
          Start
        </Button>
      </Actions>
    </>
  );
}
