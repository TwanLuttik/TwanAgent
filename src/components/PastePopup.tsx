import { useState, type ReactNode } from "react";
import type { PasteBlock } from "../lib/paste";
import { pasteToken } from "../lib/paste";
import { Symbol } from "./Symbol";
import { Popup, type PopupPoint, type PopupRect } from "./ui/popup";

/** The pasted-text popup. Viewing, editing, and flattening all happen here. */
export function PastePopup({
  paste,
  point,
  anchor,
  onClose,
  onFlatten,
  onSave,
}: {
  paste: PasteBlock;
  point: PopupPoint;
  anchor: PopupRect;
  onClose: () => void;
  /** Replace the chip with the current text. */
  onFlatten: (text: string) => void;
  onSave: (text: string) => void;
}) {
  const [text, setText] = useState(paste.text);
  const lines = text.split("\n").length;
  const meta = lines > 1 ? `${lines.toLocaleString()} lines` : `${text.length.toLocaleString()} chars`;

  return (
    <Popup point={point} anchor={anchor} label="Pasted text" width={400} onClose={onClose}>
      <div className="flex items-center gap-1 border-b border-line/60 px-2.5 py-1.5">
        <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ok">{pasteToken(paste.id)}</span>
        <span className="shrink-0 text-[11px] tabular-nums text-muted">{meta}</span>
        <PasteIconButton label="Close pasted text" title="Close" onClick={onClose}>
          <Symbol name="xmark" className="size-3" />
        </PasteIconButton>
      </div>
      <textarea
        value={text}
        aria-label="Edit pasted text"
        autoFocus
        onChange={(event) => setText(event.target.value)}
        rows={8}
        className="block max-h-64 min-h-32 w-full resize-y bg-inset/50 px-3 py-2 font-mono text-[12px] leading-relaxed outline-none"
      />
      <div className="flex gap-2 border-t border-line/60 px-2.5 py-2">
        <button
          type="button"
          onClick={() => onFlatten(text)}
          className="rounded-md border border-line px-2.5 py-1 text-[12px]"
        >
          Flatten
        </button>
        <button
          type="button"
          onClick={() => onSave(text)}
          className="rounded-md bg-accent px-2.5 py-1 text-[12px] font-medium text-on-accent"
        >
          Save
        </button>
      </div>
    </Popup>
  );
}

function PasteIconButton({
  label,
  title,
  onClick,
  children,
}: {
  label: string;
  title: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={title}
      className="flex size-6 items-center justify-center rounded text-muted hover:bg-wash hover:text-ink"
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
    >
      {children}
    </button>
  );
}
