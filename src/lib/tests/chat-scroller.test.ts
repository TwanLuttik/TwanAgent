import assert from "node:assert/strict";
import { setMaxListeners } from "node:events";
import { afterEach, describe, it } from "node:test";
import { chatAnchorFor, chatScrollFor, forgetChatScroll } from "../chat-scroll.ts";
import { CHAT_OLDER_EVENT, CHAT_TURN_ATTR, ChatScroller, chatScrollerFor, noteChatLimit } from "../chat-scroller.ts";

/** Just enough DOM for the scroller: a stack of turns with set heights. */
class FakeNode extends EventTarget {
  attrs = new Map<string, string>();
  children: FakeNode[] = [];
  isConnected = true;
  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }
  hasAttribute(name: string) {
    return this.attrs.has(name);
  }
  setAttribute(name: string, value: string) {
    this.attrs.set(name, value);
  }
  toggleAttribute(name: string, on: boolean) {
    if (on) this.attrs.set(name, "");
    else this.attrs.delete(name);
  }
  closest() {
    return null;
  }
  contains() {
    return true;
  }
  getBoundingClientRect() {
    return { top: 0, bottom: 0 };
  }
}

const fakeDocument = new EventTarget();
setMaxListeners(0, fakeDocument);
Object.assign(globalThis, { Element: FakeNode, document: fakeDocument });

class FakeTurn extends FakeNode {
  owner: FakeScroller;
  height: number;
  constructor(owner: FakeScroller, prompt: string, height: number) {
    super();
    this.owner = owner;
    this.height = height;
    this.setAttribute(CHAT_TURN_ATTR, prompt);
  }
  getBoundingClientRect() {
    let top = -this.owner.scrollTop;
    for (const turn of this.owner.turns) {
      if (turn === this) break;
      top += turn.height;
    }
    return { top, bottom: top + this.height };
  }
}

class FakeScroller extends FakeNode {
  turns: FakeTurn[] = [];
  parentElement = null;
  firstElementChild = new FakeNode();
  clientHeight = 500;
  offset = 0;
  get scrollHeight() {
    return this.turns.reduce((sum, turn) => sum + turn.height, 0);
  }
  get end() {
    return Math.max(0, this.scrollHeight - this.clientHeight);
  }
  get scrollTop() {
    return Math.min(this.offset, this.end);
  }
  set scrollTop(value: number) {
    this.offset = Math.min(Math.max(0, value), this.end);
  }
  querySelectorAll() {
    return this.turns;
  }
}

let opened: { id: string; control: ChatScroller }[] = [];
let count = 0;
const nextId = () => `chat-${++count}`;

afterEach(() => {
  for (const { id, control } of opened) {
    control.destroy();
    forgetChatScroll(id);
  }
  opened = [];
});

function mount(id: string, from = 0, to = 10, height = 300) {
  const view = new FakeScroller();
  const el = view as unknown as HTMLElement;
  const add = (a: number, b: number) => {
    const more = Array.from({ length: b - a }, (_, i) => new FakeTurn(view, `prompt ${a + i}`, height));
    view.turns = [...more, ...view.turns];
    noteChatLimit(el, view.turns.length, a > 0);
  };
  add(from, to);
  const stick = { current: false };
  const control = new ChatScroller(el, stick);
  opened.push({ id, control });
  const sync = () => control.sync(id, stick);
  sync();
  const scroll = (top: number) => {
    view.dispatchEvent(Object.assign(new Event("wheel"), { deltaY: top - view.scrollTop }));
    view.scrollTop = top;
    view.dispatchEvent(new Event("scroll"));
  };
  return { view, el, stick, control, sync, scroll, add };
}

describe("ChatScroller", () => {
  it("keeps a new chat at its end while it grows and shrinks", () => {
    const { view, stick, sync, control } = mount(nextId(), 0, 1);
    view.turns[0]!.height = 2000;
    sync();
    assert.equal(view.scrollTop, 1500);
    view.scrollTop = 1400;
    view.dispatchEvent(new Event("scroll"));
    assert.equal(view.scrollTop, 1500);
    assert.equal(stick.current, true);
    assert.equal(control.readerWantsOlder(), false);
  });

  it("eases down to a post that landed whole, until the reader scrolls away", () => {
    let frame: FrameRequestCallback | null = null;
    Object.assign(globalThis, {
      requestAnimationFrame: (cb: FrameRequestCallback) => ((frame = cb), 1),
      cancelAnimationFrame: () => (frame = null),
    });
    const tick = (after: number) => frame?.(performance.now() + after);
    try {
      const { view, stick, sync, control, scroll } = mount(nextId());
      const start = view.scrollTop;
      view.turns[9]!.height += 200;
      control.glideToEnd();
      sync();
      assert.equal(view.scrollTop, start);
      tick(100);
      assert.ok(view.scrollTop > start && view.scrollTop < view.end);
      tick(1000);
      assert.equal(view.scrollTop, view.end);

      view.turns[9]!.height += 200;
      control.glideToEnd();
      scroll(start);
      assert.equal(frame, null);
      assert.equal(stick.current, false);
      control.glideToEnd();
      assert.equal(frame, null);
    } finally {
      Object.assign(globalThis, { requestAnimationFrame: undefined, cancelAnimationFrame: undefined });
    }
  });

  it("follows the end after filling a short page", () => {
    const { view, stick, control, add } = mount(nextId(), 8, 10, 200);
    control.beforeOlder();
    add(0, 8);
    control.afterOlder();
    assert.equal(stick.current, true);
    assert.equal(view.scrollTop, view.end);
  });

  it("stays put once the reader scrolls up, and returns to the end on send", () => {
    const { view, stick, sync, scroll } = mount(nextId());
    scroll(2400);
    assert.equal(stick.current, false);
    view.turns[9]!.height = 900;
    sync();
    assert.equal(view.scrollTop, 2400);
    stick.current = true;
    sync();
    assert.equal(view.scrollTop, view.end);
  });

  it("follows again after scrolling back down", () => {
    const { view, stick, scroll } = mount(nextId());
    scroll(1000);
    scroll(view.end - 10);
    assert.equal(stick.current, true);
  });

  it("puts the same turn back when the heights above it differ", () => {
    const id = nextId();
    const first = mount(id);
    first.scroll(1250);
    first.control.destroy();
    const again = mount(id, 0, 10, 200);
    assert.equal(again.stick.current, false);
    assert.equal(again.view.scrollTop, 850);
    again.view.turns[0]!.height = 400;
    again.sync();
    assert.equal(again.view.scrollTop, 1050);
    again.scroll(950);
    assert.equal(again.view.scrollTop, 950);
  });

  it("saves the turn under the view after turns above it grow", () => {
    const id = nextId();
    const { view, sync, scroll } = mount(id);
    scroll(1250);
    assert.equal(chatAnchorFor(id)?.prompt, "prompt 4");
    view.turns[0]!.height = 600;
    sync();
    assert.equal(chatAnchorFor(id)?.prompt, "prompt 3");
  });

  it("asks for older turns when the saved one is not mounted", () => {
    const id = nextId();
    const first = mount(id);
    first.scroll(650);
    first.control.destroy();
    const again = mount(id, 6, 10);
    assert.equal(again.control.anchorMissing(), true);
    again.add(0, 6);
    again.control.afterOlder();
    assert.equal(again.control.anchorMissing(), false);
    assert.equal(again.view.scrollTop, 650);
  });

  it("falls back to the end when the saved turn is gone", () => {
    const id = nextId();
    const first = mount(id);
    first.scroll(650);
    first.control.destroy();
    const again = mount(id, 20, 30);
    noteChatLimit(again.el, 10, false);
    again.sync();
    assert.equal(again.stick.current, true);
    assert.equal(again.view.scrollTop, again.view.end);
  });

  it("keeps the reading place still while older turns mount", () => {
    const { view, control, scroll, add } = mount(nextId(), 5, 10);
    scroll(0);
    assert.equal(control.readerWantsOlder(), true);
    let asked = 0;
    view.addEventListener(CHAT_OLDER_EVENT, () => asked++);
    scroll(-10);
    assert.equal(asked, 1);
    control.beforeOlder();
    add(0, 5);
    control.afterOlder();
    assert.equal(view.scrollTop, 1500);
    view.turns[0]!.height = 400;
    view.scrollTop = 1450;
    view.dispatchEvent(new Event("scroll"));
    assert.equal(view.scrollTop, 1550);
  });

  it("does not save again after the chat was closed", () => {
    const id = nextId();
    const { sync, scroll } = mount(id);
    scroll(1000);
    forgetChatScroll(id);
    sync();
    scroll(900);
    assert.equal(chatScrollFor(id), null);
  });

  it("carries its follow state to another flag", () => {
    const id = nextId();
    const { el, control, scroll } = mount(id);
    scroll(1000);
    const shared = { current: true };
    control.sync(id, shared);
    assert.equal(shared.current, false);
    assert.equal(chatScrollerFor(el), control);
    control.destroy();
    assert.equal(chatScrollerFor(el), undefined);
  });
});
