import { useEffect, useRef } from "react";
import { Button } from "../Button";
import { useInnerEscape } from "../ui/dialog";
import { Notice } from "./ServerChrome";

/** Asks before removing a server whose mobile access couldn't be turned off. */
export function UnreleasedPrompt({ text, busy, onCancel, onConfirm }: { text: string; busy: boolean; onCancel: () => void; onConfirm: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useInnerEscape(ref, true, onCancel);
  useEffect(() => {
    ref.current?.scrollIntoView({ block: "nearest" });
  }, []);
  return (
    <div ref={ref}>
      <Notice
        tone="err"
        role="alert"
        title="Couldn't turn off mobile access"
        action={
          <>
            <Button size="sm" autoFocus disabled={busy} onClick={onCancel}>
              Cancel
            </Button>
            <Button size="sm" variant="danger" disabled={busy} onClick={onConfirm}>
              Remove anyway
            </Button>
          </>
        }
      >
        {text}
      </Notice>
    </div>
  );
}
