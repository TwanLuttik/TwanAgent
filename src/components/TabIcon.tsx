import { useId, type ReactNode } from "react";
import { Symbol } from "./Symbol";

const cut = { fill: "none", stroke: "#000", strokeWidth: 2.2, strokeLinecap: "round", strokeLinejoin: "round" } as const;

type Glyph = { body: ReactNode; cutout?: ReactNode };

const branch: Glyph = {
  body: (
    <>
      <path d="M7 6v12M17 8.5c0 4.5-2.6 5.6-5.6 6.1-2.6.4-4 1.4-4.4 3" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" />
      <circle cx="7" cy="5.5" r="3.25" />
      <circle cx="7" cy="18.5" r="3.25" />
      <circle cx="17" cy="7.5" r="3.25" />
    </>
  ),
};

/** Solid glyphs for the tab bars, drawn on one 24px grid so they carry the same weight. */
const GLYPHS: Record<string, Glyph> = {
  chat: {
    body: (
      <path d="M8.5 3h7A6 6 0 0 1 21.5 9v3a6 6 0 0 1-6 6H12l-4.3 3.1A1.05 1.05 0 0 1 6 20.25v-2.8A6 6 0 0 1 2.5 12V9a6 6 0 0 1 6-6Z" />
    ),
    cutout: <path d="M7.75 10.6h.01M12 10.6h.01M16.25 10.6h.01" {...cut} strokeWidth="3.1" />,
  },
  globe: {
    body: <circle cx="12" cy="12" r="9.75" />,
    cutout: (
      <>
        <ellipse cx="12" cy="12" rx="4.4" ry="11" {...cut} strokeWidth="1.9" />
        <path d="M1 12h22" {...cut} strokeWidth="1.9" />
      </>
    ),
  },
  pull: {
    body: (
      <>
        <path d="M6.75 8v9M17.25 17V10.5A4 4 0 0 0 13.25 6.5h-1.5m1.8-2.4-2.3 2.4 2.3 2.4" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
        <circle cx="6.75" cy="5.75" r="3.2" />
        <circle cx="6.75" cy="18.25" r="3.2" />
        <circle cx="17.25" cy="18.25" r="3.2" />
      </>
    ),
  },
  "pane.terminal": {
    body: <rect x="2.25" y="3.5" width="19.5" height="17" rx="4.5" />,
    cutout: <path d="m7.25 9.25 3 2.75-3 2.75M13 15h3.75" {...cut} strokeWidth="2.3" />,
  },
  "pane.files": {
    body: (
      <>
        <path d="M2.5 9.25V7.25a3.25 3.25 0 0 1 3.25-3.25h2.6a2.75 2.75 0 0 1 1.95.8l1.05 1.05c.23.23.55.35.88.35h6.02a3.25 3.25 0 0 1 3.25 3.05Z" />
        <path d="M2.5 11h19v5.75A3.5 3.5 0 0 1 18 20.25H6a3.5 3.5 0 0 1-3.5-3.5Z" />
      </>
    ),
  },
  "pane.git": branch,
  "pane.context": {
    body: (
      <>
        <path d="M13.5 2.6a1.25 1.25 0 0 0-1.5 1.22v7.43a.75.75 0 0 0 .75.75h7.43a1.25 1.25 0 0 0 1.22-1.5A10.2 10.2 0 0 0 13.5 2.6Z" />
        <path d="M10.25 6.3C10.25 5.1 9.2 4.3 8.1 4.7a8.75 8.75 0 1 0 11.2 11.2c.4-1.1-.4-2.15-1.6-2.15H12A1.75 1.75 0 0 1 10.25 12Z" />
      </>
    ),
  },
};

export function TabIcon({ name, className = "size-3.5" }: { name: string; className?: string }) {
  const id = `tab-icon-${useId().replace(/[^\w-]/g, "")}`;
  const glyph = GLYPHS[name];
  if (!glyph) return <Symbol name={name.endsWith(".fill") ? name : `${name}.fill`} className={className} />;
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={`block shrink-0 ${className}`} aria-hidden focusable="false">
      {glyph.cutout ? (
        <>
          <mask id={id} maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
            <rect width="24" height="24" fill="#fff" />
            {glyph.cutout}
          </mask>
          <g mask={`url(#${id})`}>{glyph.body}</g>
        </>
      ) : (
        glyph.body
      )}
    </svg>
  );
}
