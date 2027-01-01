import { useEffect, useRef, useState } from "react";
import { cn } from "../../lib/cn";
import { Symbol } from "../Symbol";
import { IconButton } from "../ui/button";
import { controlTransition } from "../ui/styles";

/** A masked field for a secret. Pasting several lines, such as a private key, keeps them. */
export function SecretInput({
  value,
  onChange,
  onEnter,
  label,
  placeholder = "Paste or type the value",
  autoFocus = false,
  disabled = false,
  compact = false,
}: {
  value: string;
  onChange: (value: string) => void;
  onEnter?: () => void;
  label: string;
  placeholder?: string;
  autoFocus?: boolean;
  disabled?: boolean;
  /** Matches the flat fields in Settings. */
  compact?: boolean;
}) {
  const [shown, setShown] = useState(false);
  const [lines, setLines] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (lines) area.current?.focus();
  }, [lines]);
  const shared = {
    "aria-label": label,
    placeholder,
    disabled,
    value,
    spellCheck: false,
    autoComplete: "off",
    autoCorrect: "off",
    autoCapitalize: "off",
    "data-1p-ignore": "",
    "data-lpignore": "true",
  } as const;
  return (
    <div
      className={cn(
        "flex min-w-0 flex-1 items-center gap-1 pr-1",
        compact
          ? "min-h-8 rounded-[8px] bg-ink/[0.05] pl-2.5 hover:bg-ink/[0.08] focus-within:ring-2 focus-within:ring-accent/30"
          : "min-h-9 rounded-[10px] bg-ink/[0.06] pl-3 ring-1 ring-ink/[0.08] ring-inset focus-within:ring-2 focus-within:ring-accent/40",
        controlTransition,
      )}
    >
      {lines ? (
        <textarea
          {...shared}
          ref={area}
          rows={4}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && onEnter) {
              event.preventDefault();
              onEnter();
            }
          }}
          className={cn("my-2 min-w-0 flex-1 resize-none bg-transparent font-mono text-[12px] leading-4 text-ink outline-none", !shown && "[-webkit-text-security:disc]")}
        />
      ) : (
        <input
          {...shared}
          type={shown ? "text" : "password"}
          autoFocus={autoFocus}
          onChange={(event) => onChange(event.target.value)}
          onPaste={(event) => {
            const text = event.clipboardData.getData("text").trim();
            if (!text.includes("\n")) return;
            event.preventDefault();
            setLines(true);
            onChange(text);
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            // This can sit inside the composer's form.
            event.preventDefault();
            onEnter?.();
          }}
          className={`${compact ? "h-8" : "h-9"} min-w-0 flex-1 bg-transparent font-mono text-[12.5px] text-ink outline-none placeholder:font-sans placeholder:text-muted`}
        />
      )}
      <IconButton tone="flat" className={compact ? "size-6" : undefined} label={shown ? "Hide value" : "Show value"} aria-pressed={shown} onClick={() => setShown(!shown)}>
        <Symbol name={shown ? "eye.slash" : "eye"} className="size-3.5" />
      </IconButton>
    </div>
  );
}
