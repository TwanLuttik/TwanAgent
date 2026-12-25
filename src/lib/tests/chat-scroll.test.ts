import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CHAT_BOTTOM_PAD_FALLBACK,
  CHAT_FOLLOW_EASE,
  CHAT_NEAR_BOTTOM_PX,
  applyComposerPadResize,
  chatBottomPadding,
  easeChatToEnd,
  followChatEnd,
  consumeOwnScroll,
  countOwnScroll,
  nextOpeningStability,
  openingFollowSettled,
  stickAfterUserScroll,
  isNearBottom,
  panesThatFollow,
  pinChatToEnd,
  scrollChatToEnd,
  chatScrollFor,
  chatScrollNearBottom,
  forgetChatScroll,
  followWhenOpening,
  rememberChatScroll,
  restoreChatScroll,
  restoreOpeningScroll,
  scrollOffsetFits,
  scrollTopAfterComposerResize,
  stickToBottomAfterRestore,
} from "../chat-scroll.ts";

describe("isNearBottom", () => {
  it("is true when the viewport is at or near the end", () => {
    assert.equal(
      isNearBottom({ scrollTop: 400, scrollHeight: 500, clientHeight: 100 }),
      true,
    );
    assert.equal(
      isNearBottom({
        scrollTop: 500 - 100 - CHAT_NEAR_BOTTOM_PX,
        scrollHeight: 500,
        clientHeight: 100,
      }),
      true,
    );
  });

  it("is false after scrolling up away from the end", () => {
    assert.equal(
      isNearBottom({ scrollTop: 0, scrollHeight: 800, clientHeight: 200 }),
      false,
    );
    assert.equal(
      isNearBottom({
        scrollTop: 500 - 100 - CHAT_NEAR_BOTTOM_PX - 1,
        scrollHeight: 500,
        clientHeight: 100,
      }),
      false,
    );
  });
});

describe("chatBottomPadding", () => {
  it("clears a tall composer so the last row can scroll above it", () => {
    assert.equal(chatBottomPadding(280), 304);
    assert.equal(chatBottomPadding(280.2), 305);
  });

  it("keeps the fallback gap before the composer is measured", () => {
    assert.equal(chatBottomPadding(0), CHAT_BOTTOM_PAD_FALLBACK);
    assert.equal(chatBottomPadding(-8), CHAT_BOTTOM_PAD_FALLBACK);
    assert.equal(chatBottomPadding(Number.NaN), CHAT_BOTTOM_PAD_FALLBACK);
  });
});

describe("scrollChatToEnd", () => {
  it("pins scrollTop to the end when stick-to-bottom is on", () => {
    const el = { scrollTop: 0, scrollHeight: 900, clientHeight: 200 };
    scrollChatToEnd(el, true);
    assert.equal(el.scrollTop, 700);
  });

  it("still reaches the end when the viewport height is unknown", () => {
    const el = { scrollTop: 0, scrollHeight: 900 };
    scrollChatToEnd(el, true);
    assert.equal(el.scrollTop, 900);
  });

  it("leaves the position alone when the user has scrolled up", () => {
    const el = { scrollTop: 40, scrollHeight: 900 };
    scrollChatToEnd(el, false);
    assert.equal(el.scrollTop, 40);
  });

  it("does nothing without a scroller", () => {
    scrollChatToEnd(null, true);
  });
});

describe("split panes follow on their own", () => {
  it("follows only the pane that is already at the bottom", () => {
    assert.deepEqual(
      panesThatFollow([
        { id: "left", nearBottom: true },
        { id: "right", nearBottom: false },
      ]),
      ["left"],
    );
    assert.deepEqual(
      panesThatFollow([
        { id: "left", nearBottom: false },
        { id: "right", nearBottom: true },
      ]),
      ["right"],
    );
    assert.deepEqual(
      panesThatFollow([
        { id: "left", nearBottom: true },
        { id: "right", nearBottom: true },
      ]),
      ["left", "right"],
    );
    assert.deepEqual(
      panesThatFollow([
        { id: "left", nearBottom: false },
        { id: "right", nearBottom: false },
      ]),
      [],
    );
  });

  it("does not follow a saved offset the transcript cannot reach yet", () => {
    const short = { scrollTop: 0, scrollHeight: 200, clientHeight: 200 };
    assert.equal(stickToBottomAfterRestore(short, null), true);
    assert.equal(stickToBottomAfterRestore(short, 800), false);
    const atEnd = { scrollTop: 700, scrollHeight: 900, clientHeight: 200 };
    assert.equal(stickToBottomAfterRestore(atEnd, 700), true);
    const up = { scrollTop: 40, scrollHeight: 900, clientHeight: 200 };
    assert.equal(stickToBottomAfterRestore(up, 40), false);
  });

  it("waits to restore until the scroller can hold the saved offset", () => {
    const short = { scrollHeight: 200, clientHeight: 200 };
    assert.equal(scrollOffsetFits(short, null), true);
    assert.equal(scrollOffsetFits(short, 0), true);
    assert.equal(scrollOffsetFits(short, CHAT_NEAR_BOTTOM_PX), true);
    assert.equal(scrollOffsetFits(short, CHAT_NEAR_BOTTOM_PX + 1), false);
    assert.equal(scrollOffsetFits(short, 800), false);
    const tall = { scrollHeight: 900, clientHeight: 200 };
    assert.equal(scrollOffsetFits(tall, 700), true);
    assert.equal(scrollOffsetFits(tall, 700 + CHAT_NEAR_BOTTOM_PX), true);
    assert.equal(scrollOffsetFits(tall, 700 + CHAT_NEAR_BOTTOM_PX + 1), false);
  });
});

describe("restoreChatScroll", () => {
  it("pins a chat left at the bottom even when the saved offset is taller than this page", () => {
    const page = { scrollTop: 0, scrollHeight: 400, clientHeight: 300 };
    assert.deepEqual(restoreChatScroll(page, 5000, true), { scrollTop: 100, stick: true });
  });

  it("does not stick when a scrolled-up offset does not fit the mounted page", () => {
    const page = { scrollTop: 0, scrollHeight: 400, clientHeight: 300 };
    assert.deepEqual(restoreChatScroll(page, 5000, false), { scrollTop: 0, stick: false });
  });

  it("puts a fitting offset back and follows only when that offset is the end", () => {
    const page = { scrollTop: 0, scrollHeight: 900, clientHeight: 200 };
    assert.deepEqual(restoreChatScroll(page, 40, false), { scrollTop: 40, stick: false });
    assert.deepEqual(restoreChatScroll(page, 700, false), { scrollTop: 700, stick: true });
  });

  it("follows when the chat has never been scrolled", () => {
    const page = { scrollTop: 12, scrollHeight: 900, clientHeight: 200 };
    assert.deepEqual(restoreChatScroll(page, null, false), { scrollTop: 700, stick: true });
  });

  it("remembers whether the chat was near the bottom", () => {
    rememberChatScroll("restore-chat", 5000, true);
    assert.equal(chatScrollFor("restore-chat"), 5000);
    assert.equal(chatScrollNearBottom("restore-chat"), true);
    rememberChatScroll("restore-chat", 10, false);
    assert.equal(chatScrollFor("restore-chat"), 10);
    assert.equal(chatScrollNearBottom("restore-chat"), false);
    forgetChatScroll("restore-chat");
    assert.equal(chatScrollFor("restore-chat"), null);
    assert.equal(chatScrollNearBottom("restore-chat"), false);
  });
});

describe("followWhenOpening", () => {
  it("starts a chat that has not been opened at the end", () => {
    assert.equal(followWhenOpening(null, false), true);
  });

  it("keeps a place the reader already left, and follows only from the end", () => {
    assert.equal(followWhenOpening(40, false), false);
    assert.equal(followWhenOpening(0, false), false);
    assert.equal(followWhenOpening(700, true), true);
  });
});

describe("restoreOpeningScroll", () => {
  const page = { scrollTop: 0, scrollHeight: 900, clientHeight: 200 };

  it("follows when this chat has never been scrolled", () => {
    assert.deepEqual(restoreOpeningScroll(page, null, false), {
      scrollTop: 700,
      follow: true,
      pending: null,
    });
  });

  it("puts a scrolled-up chat back and does not follow", () => {
    assert.deepEqual(restoreOpeningScroll(page, 40, false), {
      scrollTop: 40,
      follow: false,
      pending: null,
    });
  });

  it("puts a bottom chat back and keeps following the new end", () => {
    assert.deepEqual(restoreOpeningScroll(page, 700, true), {
      scrollTop: 700,
      follow: true,
      pending: null,
    });
  });

  it("waits to restore a scrolled-up offset the page cannot hold yet", () => {
    const short = { scrollTop: 12, scrollHeight: 400, clientHeight: 300 };
    assert.deepEqual(restoreOpeningScroll(short, 5000, false), {
      scrollTop: 12,
      follow: false,
      pending: 5000,
    });
  });

  it("follows a bottom chat whose saved offset is taller than this page", () => {
    const short = { scrollTop: 0, scrollHeight: 400, clientHeight: 300 };
    assert.deepEqual(restoreOpeningScroll(short, 5000, true), {
      scrollTop: 100,
      follow: true,
      pending: null,
    });
  });
});

describe("scrollTopAfterComposerResize", () => {
  const atEnd = { scrollTop: 500, scrollHeight: 700, clientHeight: 200 };

  it("follows the composer down when a pinned chat's field shrinks", () => {
    // Enter clears a tall draft. The pad is still the old height here.
    assert.equal(scrollTopAfterComposerResize(atEnd, 200, 80, true), 380);
  });

  it("does not move a reader who has scrolled up", () => {
    const up = { scrollTop: 40, scrollHeight: 700, clientHeight: 200 };
    assert.equal(scrollTopAfterComposerResize(up, 200, 80, false), 40);
  });

  it("clamps a position the shorter pad can no longer reach", () => {
    const near = { scrollTop: 450, scrollHeight: 700, clientHeight: 200 };
    assert.equal(scrollTopAfterComposerResize(near, 200, 80, false), 380);
  });

  it("writes the shorter pad before reporting the pinned scroll", () => {
    const pad = { style: { paddingBottom: "200px" }, dataset: {} as { chatPadMode?: string } };
    const scroller = {
      scrollTop: 500,
      scrollHeight: 700,
      clientHeight: 200,
      querySelector: () => pad,
    };
    assert.equal(applyComposerPadResize(scroller, 80, true), 380);
    assert.equal(pad.style.paddingBottom, "80px");
    assert.equal(applyComposerPadResize(scroller, 80, true), null);
  });
});

describe("pinChatToEnd", () => {
  it("jumps to the end in one assignment while pinned", () => {
    const el = { scrollTop: 10, scrollHeight: 900, clientHeight: 200 };
    pinChatToEnd(el, true);
    assert.equal(el.scrollTop, 700);
  });

  it("does not move the scroller after the user has scrolled up", () => {
    const el = { scrollTop: 40, scrollHeight: 900, clientHeight: 200 };
    pinChatToEnd(el, false);
    assert.equal(el.scrollTop, 40);
    pinChatToEnd(null, true);
  });
});

describe("own scroll events", () => {
  it("ignores one event per programmatic move and then hears the user", () => {
    const once = countOwnScroll(0, true);
    assert.equal(once, 1);
    const ignored = consumeOwnScroll(once);
    assert.equal(ignored.own, true);
    const user = consumeOwnScroll(ignored.pending);
    assert.equal(user.own, false);
    assert.equal(countOwnScroll(0, false), 0);
  });
});

describe("stickAfterUserScroll", () => {
  it("lets go when the user scrolls up, even close to the end", () => {
    assert.equal(stickAfterUserScroll(500, 490, true), false);
  });

  it("keeps following when the user is still at the end", () => {
    assert.equal(stickAfterUserScroll(500, 500, true), true);
    assert.equal(stickAfterUserScroll(400, 500, true), true);
  });

  it("stays released while the user is above the end", () => {
    assert.equal(stickAfterUserScroll(100, 180, false), false);
  });

  it("keeps a follow that has not reached the end yet", () => {
    assert.equal(stickAfterUserScroll(0, 0, false, true), true);
    assert.equal(stickAfterUserScroll(0, 120, false, true), true);
  });

  it("releases a follow when the user scrolls up", () => {
    assert.equal(stickAfterUserScroll(400, 360, true, true), false);
  });
});

describe("opening scroll stability", () => {
  it("waits through a guessed height and a later correction", () => {
    const first = nextOpeningStability(-1, 800, 0);
    assert.equal(first.settled, false);
    assert.equal(first.stable, 0);
    const held = nextOpeningStability(first.height, 800, first.stable);
    assert.equal(held.settled, false);
    const again = nextOpeningStability(held.height, 800, held.stable);
    assert.equal(again.settled, true);
    const grown = nextOpeningStability(again.height, 1100, again.stable);
    assert.equal(grown.settled, false);
    assert.equal(grown.stable, 0);
  });
});

describe("openingFollowSettled", () => {
  it("keeps following until the end has the same height twice", () => {
    const first = openingFollowSettled(-1, 800, true);
    assert.equal(first.settled, false);
    assert.equal(first.seenHeight, 800);
    const grown = openingFollowSettled(first.seenHeight, 1100, true);
    assert.equal(grown.settled, false);
    assert.equal(grown.seenHeight, 1100);
    const again = openingFollowSettled(grown.seenHeight, 1100, true);
    assert.equal(again.settled, true);
  });

  it("does not settle while the view is still short of the end", () => {
    const mid = openingFollowSettled(800, 1100, false);
    assert.equal(mid.settled, false);
    assert.equal(mid.seenHeight, 800);
  });
});

describe("followChatEnd", () => {
  it("jumps a long distance instead of easing through it", () => {
    const el = { scrollTop: 0, scrollHeight: 900, clientHeight: 200 };
    assert.equal(followChatEnd(el, true), false);
    assert.equal(el.scrollTop, 700);
  });

  it("snaps a short gap so streaming text does not lag", () => {
    const el = { scrollTop: 680, scrollHeight: 900, clientHeight: 200 };
    assert.equal(followChatEnd(el, true), false);
    assert.equal(el.scrollTop, 700);
  });

  it("does not move once the user has scrolled up", () => {
    const el = { scrollTop: 40, scrollHeight: 900, clientHeight: 200 };
    assert.equal(followChatEnd(el, false), false);
    assert.equal(el.scrollTop, 40);
  });
});

describe("easeChatToEnd", () => {
  it("moves part of the way and reports that more following is needed", () => {
    const el = { scrollTop: 0, scrollHeight: 900, clientHeight: 200 };
    assert.equal(easeChatToEnd(el, true), true);
    assert.equal(el.scrollTop, 700 * CHAT_FOLLOW_EASE);
    assert.ok(el.scrollTop > 0 && el.scrollTop < 700);
  });

  it("keeps closing a gap that appears after the first move, the way a code block grows", () => {
    const el = { scrollTop: 700, scrollHeight: 900, clientHeight: 200 };
    assert.equal(easeChatToEnd(el, true), false);
    el.scrollHeight = 1400;
    let guard = 0;
    while (easeChatToEnd(el, true) && guard < 40) guard += 1;
    assert.equal(el.scrollTop, 1200);
    assert.ok(guard > 1);
  });

  it("stops when the user has scrolled up or there is no scroller", () => {
    const el = { scrollTop: 40, scrollHeight: 900, clientHeight: 200 };
    assert.equal(easeChatToEnd(el, false), false);
    assert.equal(el.scrollTop, 40);
    assert.equal(easeChatToEnd(null, true), false);
  });
});
