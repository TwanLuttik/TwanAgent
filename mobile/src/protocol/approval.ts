// Keeps approvals honest on the phone. The host enforces the same rules;
// this is a second check so nothing misleading is ever approvable here.
import type { Approval } from "./types.ts";

export const APPROVAL_MAX = 4000;
export const REVIEW_ON_DESKTOP = "This can't be shown in full on your phone. Review it on your desktop.";

// Controls, bidi and format marks, odd spaces, invisible fillers, right-to-left
// scripts, and private use. Explicit ranges, which every JS engine supports.
const HIDDEN: [number, number][] = [
  [0x0, 0x8], [0xb, 0x1f], [0x7f, 0xa0], [0xad, 0xad], [0x34f, 0x34f], [0x590, 0x8ff],
  [0x115f, 0x1160], [0x1680, 0x1680], [0x17b4, 0x17b5], [0x180b, 0x180f], [0x2000, 0x200f],
  [0x2028, 0x202f], [0x205f, 0x206f], [0x2800, 0x2800], [0x3000, 0x3000], [0x3164, 0x3164],
  [0xd800, 0xf8ff], [0xfb1d, 0xfdff], [0xfe00, 0xfe0f], [0xfe70, 0xfeff], [0xffa0, 0xffa0],
  [0xfff0, 0xffff], [0x10800, 0x10fff], [0x1bca0, 0x1bca3], [0x1d159, 0x1d159],
  [0x1d173, 0x1d17a], [0x1e800, 0x1efff], [0xe0000, 0x10ffff],
];

const hidden = (c: number) => (c >= 0x20 && c < 0x7f ? false : HIDDEN.some(([a, b]) => c >= a && c <= b));

/** Shows hidden characters as visible `<U+202E>` marks. */
export function reveal(text: string): { text: string; changed: boolean } {
  let out = "";
  let changed = false;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (hidden(c)) {
      changed = true;
      out += `<U+${c.toString(16).toUpperCase().padStart(4, "0")}>`;
    } else out += ch;
  }
  return { text: changed ? out : text, changed };
}

/** A one-line label without hidden characters. */
export function label(text: string): string {
  let out = "";
  for (const ch of text) if (!hidden(ch.codePointAt(0)!)) out += ch;
  return out;
}

export function guardApproval(a: Approval): Approval {
  const shown = reveal(a.detail);
  const chars = [...shown.text];
  const long = chars.length > APPROVAL_MAX;
  const out: Approval = { ...a, who: label(a.who), title: label(a.title), detail: long ? `${chars.slice(0, APPROVAL_MAX).join("")}…` : shown.text };
  if (a.desktop_only || shown.changed || long || !a.detail.trim()) out.desktop_only = true;
  else delete out.desktop_only;
  return out;
}
