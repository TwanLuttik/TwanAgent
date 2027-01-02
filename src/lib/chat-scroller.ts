import {
  CHAT_NEAR_BOTTOM_PX,
  chatAnchorFor,
  chatScrollFor,
  chatScrollMax,
  chatScrollNearBottom,
  findAnchorTurn,
  followWhenOpening,
  isNearBottom,
  onForgetChatScroll,
  rememberChatScroll,
  stickAfterUserScroll,
  type ChatAnchor,
} from "./chat-scroll.ts";
import { hasDeferredTranscript, previewOnScreen } from "./transcript-open.ts";

/** On each turn of a transcript. The value is `anchorPrompt` of its prompt. */
export const CHAT_TURN_ATTR = "data-chat-turn";
/** Wraps a finished turn whose off-screen height is only guessed. */
export const CHAT_SETTLED_ATTR = "data-chat-settled";
/** On each row of a captain feed, which anchors on whole rows. */
const FEED_ROW_ATTR = "data-feed";
/** On the scroller: how many rows of the transcript are mounted. */
const CHAT_LIMIT_ATTR = "data-chat-limit";
/** On the scroller while older turns exist that are not mounted. */
const CHAT_MORE_ATTR = "data-chat-more";
/** The reader scrolled up against the top, where no scroll event fires. */
export const CHAT_OLDER_EVENT = "chat-older";
/** On a turn whose prompt is mounted but whose first rows are not. */
export const CHAT_CUT_ATTR = "data-chat-cut";
/** Lays one turn out at its real size even off screen. */
const MEASURE_ATTR = "data-chat-measure";

/** Newly revealed turns take a few frames to reach their real size. */
const SHIFT_MS = 600;
/** How long the view takes to ease down to a post that landed whole. */
const GLIDE_MS = 360;
const UP_KEYS = new Set(["ArrowUp", "PageUp", "Home"]);
const DOWN_KEYS = new Set(["ArrowDown", "PageDown", "End", " "]);

/** A row to keep still while turns mount above it. `at` is its offset in the content. */
type Shift = { anchor: ChatAnchor; row: Element; at: number; until: number };

/**
 * `waiting`: the chosen chat is not placed yet.
 * `held`: a restored place, kept until the reader touches the transcript.
 * `free`: the reader moves it. Following the end is `stick`, which sending a prompt also turns on.
 */
type Place =
  | { kind: "waiting" }
  | { kind: "held"; anchor: ChatAnchor; found: boolean }
  | { kind: "free"; at: number; shift: Shift | null };

const scrollers = new WeakMap<HTMLElement, ChatScroller>();

export function chatScrollerFor(el: HTMLElement | null | undefined): ChatScroller | undefined {
  return el ? scrollers.get(el) : undefined;
}

export function noteChatLimit(el: HTMLElement, limit: number, more: boolean) {
  el.setAttribute(CHAT_LIMIT_ATTR, String(limit));
  el.toggleAttribute(CHAT_MORE_ATTR, more);
}

function turnsIn(el: HTMLElement): HTMLElement[] {
  return [...el.querySelectorAll<HTMLElement>(`[${CHAT_TURN_ATTR}], [${FEED_ROW_ATTR}]`)];
}

function promptOf(turn: HTMLElement): string {
  return turn.getAttribute(CHAT_TURN_ATTR) ?? turn.getAttribute(FEED_ROW_ATTR) ?? "";
}

function rowsIn(turn: HTMLElement): Element[] {
  if (turn.hasAttribute(FEED_ROW_ATTR)) return [];
  return [...turn.children].filter((row) => !row.hasAttribute("aria-hidden"));
}

function readAnchor(el: HTMLElement): ChatAnchor | null {
  const turns = turnsIn(el);
  const edge = el.getBoundingClientRect().top;
  const index = turns.findIndex((turn) => turn.getBoundingClientRect().bottom > edge);
  const turn = turns[index];
  if (!turn) return null;
  const rows = rowsIn(turn);
  const at = rows.findIndex((row) => row.getBoundingClientRect().bottom > edge);
  // Rows counted from the start would shift once the missing ones mount.
  const prompt = at > 0 && turn.hasAttribute(CHAT_CUT_ATTR) ? "" : promptOf(turn);
  const row = at < 0 || prompt ? at : rows.length - 1 - at;
  return {
    fromEnd: turns.length - 1 - index,
    prompt,
    row,
    offset: edge - (rows[at] ?? turn).getBoundingClientRect().top,
    limit: Number(el.getAttribute(CHAT_LIMIT_ATTR)) || 0,
  };
}

function findRow(el: HTMLElement, anchor: ChatAnchor): Element | null {
  const turns = turnsIn(el);
  const turn = turns[findAnchorTurn(turns.map(promptOf), anchor)];
  if (!turn) return null;
  (turn.closest(`[${CHAT_SETTLED_ATTR}]`) ?? turn).setAttribute(MEASURE_ATTR, "");
  if (anchor.row < 0) return turn;
  const rows = rowsIn(turn);
  if (anchor.prompt && anchor.row > 0 && turn.hasAttribute(CHAT_CUT_ATTR)) return null;
  return rows[anchor.prompt ? anchor.row : rows.length - 1 - anchor.row] ?? turn;
}

/** Places an opened chat, follows its end, and remembers where the reader was. */
export class ChatScroller {
  private readonly el: HTMLElement;
  private readonly stage: HTMLElement;
  private stick: { current: boolean };
  private readonly observer: ResizeObserver | null;
  private readonly stopForget: () => void;
  private content: Element | null = null;
  private id = "";
  private forgotten = false;
  private place: Place = { kind: "waiting" };
  private glide: { from: number; start: number; frame: number } | null = null;

  constructor(el: HTMLElement, stick: { current: boolean }) {
    this.el = el;
    // The pinned prompt beside the scroller can move it too.
    this.stage = el.parentElement ?? el;
    this.stick = stick;
    scrollers.set(el, this);
    el.addEventListener("scroll", this.onScroll, { passive: true });
    el.addEventListener("wheel", this.onWheel, { passive: true });
    el.addEventListener("touchmove", this.letGo, { passive: true });
    this.stage.addEventListener("click", this.onClick, true);
    document.addEventListener("keydown", this.onKey, true);
    this.observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => this.sync(this.id, this.stick));
    this.observer?.observe(el);
    this.stopForget = onForgetChatScroll((id) => {
      if (id === this.id) this.forgotten = true;
    });
  }

  destroy() {
    const { el } = this;
    this.stopGlide();
    el.removeEventListener("scroll", this.onScroll);
    el.removeEventListener("wheel", this.onWheel);
    el.removeEventListener("touchmove", this.letGo);
    this.stage.removeEventListener("click", this.onClick, true);
    document.removeEventListener("keydown", this.onKey, true);
    this.observer?.disconnect();
    this.stopForget();
    scrollers.delete(el);
  }

  /** Call after each commit. An empty `id` means the chosen transcript is not in the scroller yet. */
  sync(id: string, stick: { current: boolean }) {
    if (stick !== this.stick) {
      stick.current = this.stick.current;
      this.stick = stick;
    }
    const content = this.el.firstElementChild;
    if (content !== this.content) {
      if (this.content) this.observer?.unobserve(this.content);
      if (content) this.observer?.observe(content);
      this.content = content;
    }
    if (id !== this.id) {
      this.stopGlide();
      this.id = id;
      this.forgotten = false;
      this.place = { kind: "waiting" };
      this.stick.current = false;
    }
    // A hidden scroller has no layout. The observer calls again when it shows.
    if (!id || this.el.clientHeight <= 0) return;
    if (this.place.kind === "waiting") {
      this.open(id);
      this.settle();
      return;
    }
    this.onScroll();
    // Turns above can change size, which moves the place under a still scroller.
    // A nudge that let go of the end without moving keeps following on return.
    if (this.place.kind === "free" && !this.stick.current && !chatScrollNearBottom(id)) this.remember(false);
  }

  /** This chat has not been placed yet, so nobody is reading partway up. */
  unplaced(id: string): boolean {
    return this.id !== id || this.place.kind === "waiting";
  }

  /** The restored place is in turns that are not mounted yet. */
  anchorMissing(): boolean {
    return this.place.kind === "held" && !this.place.found;
  }

  /** The reader is at the top of the mounted turns. Placement near the top is not the reader. */
  readerWantsOlder(within = CHAT_NEAR_BOTTOM_PX): boolean {
    return (
      this.place.kind === "free" &&
      !this.stick.current &&
      (!this.place.shift || performance.now() > this.place.shift.until) &&
      this.el.scrollTop <= within
    );
  }

  /** The view follows the end, so rows added above it cannot move what is read. */
  following(): boolean {
    return this.place.kind === "free" && this.stick.current;
  }

  /** Content just grew by a whole post. Ease to the end instead of jumping there. */
  glideToEnd() {
    if (!this.following() || this.el.clientHeight <= 0) return;
    if (typeof requestAnimationFrame !== "function" || document.hidden) return;
    const end = chatScrollMax(this.el);
    // A long way down starts closer, so the feed does not streak past.
    const from = Math.max(this.el.scrollTop, end - this.el.clientHeight * 0.6);
    if (end - from < 1) return;
    this.stopGlide();
    this.moveTo(from);
    this.glide = { from, start: performance.now(), frame: requestAnimationFrame(this.step) };
  }

  /** Bring a row into view, `gap` below the top, and stop following the end. */
  reveal(row: Element, gap: number) {
    this.letGo();
    this.leaveEnd();
    // A smooth scroll would fight rows that just mounted above.
    if (this.place.kind === "free") this.place.shift = null;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    this.el.scrollTo({ top: Math.max(0, this.contentTop(row) - gap), behavior: reduce ? "auto" : "smooth" });
  }

  private readonly step = (now: number) => {
    const glide = this.glide;
    if (!glide) return;
    const t = Math.min(1, Math.max(0, (now - glide.start) / GLIDE_MS));
    if (t >= 1 || !this.following() || this.el.clientHeight <= 0) {
      this.glide = null;
      this.settle();
      return;
    }
    const eased = 1 - (1 - t) ** 3;
    this.moveTo(glide.from + (chatScrollMax(this.el) - glide.from) * eased);
    glide.frame = requestAnimationFrame(this.step);
  };

  private stopGlide() {
    if (!this.glide) return;
    cancelAnimationFrame(this.glide.frame);
    this.glide = null;
  }

  /** Older turns mount on the next commit. Keep what is on screen still. */
  beforeOlder() {
    if (this.place.kind !== "free" || this.stick.current) return;
    if (this.place.shift) {
      this.settle();
      if (this.place.shift) {
        this.place.shift.until = Infinity;
        return;
      }
    }
    const anchor = readAnchor(this.el);
    const row = anchor && findRow(this.el, anchor);
    if (!anchor || !row) return;
    this.place.shift = { anchor, row, at: this.contentTop(row), until: Infinity };
  }

  afterOlder() {
    if (this.place.kind === "free" && this.place.shift?.until === Infinity) {
      this.place.shift.until = performance.now() + SHIFT_MS;
    }
    this.settle();
  }

  private open(id: string) {
    const saved = chatScrollFor(id);
    const anchor = chatAnchorFor(id);
    const follow = followWhenOpening(saved, chatScrollNearBottom(id));
    this.stick.current = follow;
    if (!follow && anchor) {
      this.place = { kind: "held", anchor, found: false };
      return;
    }
    if (!follow) this.el.scrollTop = saved ?? 0;
    this.place = { kind: "free", at: this.el.scrollTop, shift: null };
  }

  private settle() {
    if (this.place.kind === "waiting" || this.el.clientHeight <= 0) return;
    if (this.glide) {
      if (this.stick.current) return;
      this.stopGlide();
    }
    if (this.stick.current) {
      this.moveTo(chatScrollMax(this.el));
      this.place = { kind: "free", at: this.el.scrollTop, shift: null };
      this.remember(true);
      return;
    }
    if (this.place.kind === "held") {
      const row = findRow(this.el, this.place.anchor);
      this.place.found = row != null;
      if (row) this.moveTo(this.contentTop(row) + this.place.anchor.offset);
      else if (!this.el.hasAttribute(CHAT_MORE_ATTR) && !hasDeferredTranscript(this.id) && !previewOnScreen(this.id)) {
        // That turn is gone from the conversation. Fall back to its end.
        this.stick.current = true;
        this.settle();
      }
      return;
    }
    const { shift } = this.place;
    if (!shift) return;
    if (performance.now() > shift.until) {
      this.place.shift = null;
      return;
    }
    if (!shift.row.isConnected) {
      const row = findRow(this.el, shift.anchor);
      if (!row) {
        this.place.shift = null;
        return;
      }
      shift.row = row;
    }
    const at = this.contentTop(shift.row);
    const before = this.el.scrollTop;
    this.moveTo(before + at - shift.at);
    shift.at = at;
    const moved = this.el.scrollTop - before;
    if (!moved) return;
    this.place.at += moved;
    this.remember(false);
  }

  private contentTop(row: Element): number {
    return row.getBoundingClientRect().top - this.el.getBoundingClientRect().top + this.el.scrollTop;
  }

  private moveTo(top: number) {
    if (Math.abs(this.el.scrollTop - top) >= 0.5) this.el.scrollTop = top;
  }

  private remember(atEnd: boolean) {
    if (this.forgotten || !this.id) return;
    rememberChatScroll(this.id, this.el.scrollTop, atEnd, atEnd ? null : readAnchor(this.el));
  }

  private readonly letGo = () => {
    this.settle();
    if (this.place.kind === "held") this.place = { kind: "free", at: this.el.scrollTop, shift: null };
  };

  private leaveEnd() {
    // Let go before the scroll event. A short nudge is still inside the bottom band.
    if (this.place.kind !== "free" || !this.stick.current || this.el.scrollTop <= 0) return;
    this.stopGlide();
    this.stick.current = false;
    this.place.at = this.el.scrollTop;
  }

  private readonly onClick = (event: MouseEvent) => {
    if (!this.inTranscript(event.target)) return;
    this.letGo();
    if (this.place.kind === "free") this.place.shift = null;
  };

  private readonly onWheel = (event: WheelEvent) => {
    if (!event.deltaY) return;
    this.letGo();
    if (event.deltaY > 0) return;
    this.leaveEnd();
    if (this.el.scrollTop <= 0) this.el.dispatchEvent(new Event(CHAT_OLDER_EVENT));
  };

  private readonly onKey = (event: KeyboardEvent) => {
    if (event.key === "f" && (event.metaKey || event.ctrlKey)) return this.letGo();
    if (!this.inTranscript(event.target)) return;
    if (!UP_KEYS.has(event.key) && !DOWN_KEYS.has(event.key)) return;
    this.letGo();
    if (UP_KEYS.has(event.key) && this.el.contains(event.target as Node)) this.leaveEnd();
  };

  private inTranscript(target: EventTarget | null): boolean {
    return (
      target instanceof Element &&
      !target.closest("textarea, input, [contenteditable='true'], [data-composer-dock]")
    );
  }

  private readonly onScroll = () => {
    if (this.place.kind === "waiting" || this.el.clientHeight <= 0) return;
    // While following, only the content resizing moves this. Wheel and keys let go first.
    this.settle();
    if (this.place.kind !== "free" || this.stick.current) return;
    const top = this.el.scrollTop;
    const before = this.place.at;
    if (Math.abs(top - before) < 0.5) return;
    this.place.at = top;
    const atEnd = !this.place.shift && stickAfterUserScroll(before, top, isNearBottom(this.el));
    if (atEnd) this.stick.current = true;
    this.remember(atEnd);
  };
}
