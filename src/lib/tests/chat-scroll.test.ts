import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CHAT_BOTTOM_PAD_FALLBACK,
  CHAT_NEAR_BOTTOM_PX,
  anchorPrompt,
  chatAnchorFor,
  chatBottomPadding,
  chatScrollFor,
  chatScrollMax,
  chatScrollNearBottom,
  findAnchorTurn,
  followWhenOpening,
  forgetChatScroll,
  isNearBottom,
  onForgetChatScroll,
  rememberChatScroll,
  stickAfterUserScroll,
  type ChatAnchor,
} from "../chat-scroll.ts";

const anchor: ChatAnchor = { fromEnd: 2, prompt: "fix it", row: 1, offset: 30, limit: 96 };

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

describe("chatScrollMax", () => {
  it("is the furthest the scroller can go", () => {
    assert.equal(chatScrollMax({ scrollHeight: 900, clientHeight: 200 }), 700);
    assert.equal(chatScrollMax({ scrollHeight: 100, clientHeight: 200 }), 0);
  });
});

describe("remembered chat scroll", () => {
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

  it("keeps the anchored turn only away from the end", () => {
    rememberChatScroll("anchored", 400, false, anchor);
    assert.deepEqual(chatAnchorFor("anchored"), anchor);
    rememberChatScroll("anchored", 900, true, anchor);
    assert.equal(chatAnchorFor("anchored"), null);
    rememberChatScroll("anchored", 400, false, anchor);
    forgetChatScroll("anchored");
    assert.equal(chatAnchorFor("anchored"), null);
  });

  it("tells listeners when a chat is forgotten", () => {
    const heard: string[] = [];
    const stop = onForgetChatScroll((id) => heard.push(id));
    forgetChatScroll("a");
    stop();
    forgetChatScroll("b");
    assert.deepEqual(heard, ["a"]);
  });
});

describe("findAnchorTurn", () => {
  const prompts = ["one", "fix it", "three", "four"];

  it("finds the turn by its distance from the end", () => {
    assert.equal(findAnchorTurn(prompts, anchor), 1);
    assert.equal(findAnchorTurn(["zero", ...prompts], anchor), 2);
  });

  it("still finds it after new turns were added", () => {
    assert.equal(findAnchorTurn([...prompts, "five"], anchor), 1);
    assert.equal(findAnchorTurn([...prompts.slice(1), "five", "six"], anchor), 0);
  });

  it("reports a turn that is not mounted", () => {
    assert.equal(findAnchorTurn(["three", "four"], anchor), -1);
    assert.equal(findAnchorTurn([], anchor), -1);
  });

  it("picks the nearest of repeated prompts", () => {
    assert.equal(findAnchorTurn(["fix it", "x", "y", "fix it", "z"], { fromEnd: 0, prompt: "fix it" }), 3);
  });

  it("uses the distance alone for a turn without a prompt", () => {
    assert.equal(findAnchorTurn(["", "a"], { fromEnd: 1, prompt: "" }), 0);
    assert.equal(findAnchorTurn(["a"], { fromEnd: 1, prompt: "" }), -1);
  });

  it("keeps a short, trimmed prompt", () => {
    assert.equal(anchorPrompt("  hello\n"), "hello");
    assert.equal(anchorPrompt("x".repeat(200)).length, 80);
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
});
