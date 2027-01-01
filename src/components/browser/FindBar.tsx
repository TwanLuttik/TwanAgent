import { useEffect, useRef, useState } from "react";
import * as api from "../../lib/tauri";
import { Symbol } from "../Symbol";
import { ToolButton } from "./BrowserBits";

/** Sits above the page, since the page would cover a floating one. */
export function FindBar({ id, nonce, onClose }: { id: string; nonce: number; onClose: () => void }) {
  const field = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<{ found: boolean; count: number } | null>(null);
  const turn = useRef(0);

  useEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, [nonce]);

  function find(text: string, back: boolean, fresh: boolean) {
    const mine = ++turn.current;
    void api.browserFind(id, text, back, fresh).then(
      (next) => {
        if (mine === turn.current) setResult(text ? next : null);
      },
      () => {
        if (mine === turn.current) setResult(null);
      },
    );
  }

  useEffect(() => {
    const timer = window.setTimeout(() => find(query, false, true), 120);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, id]);

  useEffect(() => () => void api.browserFind(id, "", false, true).catch(() => undefined), [id]);

  return (
    <div className="flex h-10 shrink-0 items-center gap-1 border-b border-line/40 px-2">
      <label className="flex h-7 min-w-0 flex-1 items-center gap-2 rounded-[8px] bg-ink/[0.05] px-2.5 focus-within:ring-2 focus-within:ring-accent/30 sm:max-w-80">
        <Symbol name="magnifyingglass" className="size-3 text-muted" />
        <input
          ref={field}
          aria-label="Find in page"
          placeholder="Find in page"
          spellCheck={false}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Enter") {
              event.preventDefault();
              if (query) find(query, event.shiftKey, false);
            } else if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              onClose();
            }
          }}
          className="h-full min-w-0 flex-1 bg-transparent text-[12px] text-ink outline-none placeholder:text-muted"
        />
        <span role="status" className="shrink-0 text-[11px] text-muted tabular-nums">
          {!result ? "" : !result.found ? "No matches" : result.count === 1 ? "1 match" : `${result.count}${result.count >= 999 ? "+" : ""} matches`}
        </span>
      </label>
      <ToolButton icon="chevron.up" label="Previous match" disabled={!result?.found} onClick={() => find(query, true, false)} />
      <ToolButton icon="chevron.down" label="Next match" disabled={!result?.found} onClick={() => find(query, false, false)} />
      <div className="flex-1" />
      <ToolButton icon="xmark" label="Close find bar" onClick={onClose} />
    </div>
  );
}
