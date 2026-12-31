import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { transcriptItems } from "../transcript.ts";
import {
  canPersistTurn,
  closeDanglingToolCalls,
  hostedChatToOpen,
  chatKeptAfterReload,
  liveTurnMessages,
  mergeFinishedTranscript,
  mergeHostedTranscript,
  transcriptKeepingLiveTurn,
  clearPendingForChat,
  clearUnseenFinished,
  dequeuePending,
  claimDraftForChat,
  draftForChat,
  forgetUnsavedDraft,
  enqueuePending,
  isEmptyCompletion,
  activityFromTurnStatus,
  mergeSavedTranscript,
  providerRetryStatus,
  isProviderRetryStatus,
  markUnseenFinished,
  pendingEditBlocksSend,
  pendingForChat,
  pendingIndexAfterRemove,
  removePending,
  setDraftForChat,
  skipToolIfAborted,
  chatHasRunningTurn,
  keepTurnStartedAt,
  patchRunningTurn,
  composerRowForOpen,
  composerSettingsForChat,
  effortForModel,
  modelIdForPersist,
  turnModelForOpenedChat,
  messagesForSend,
  movedConversation,
  modelForTurn,
  localTurnsToRejoin,
  foregroundRunningId,
  runningTurnStartedAt,
  chatShouldQueue,
  shouldQueueForChat,
  commitPartialReply,
  messagesShowStream,
  replyCoversStream,
  takeNextPending,
  updatePending,
  turnAppliesToChat,
  turnFailureMessage,
  promptImageKey,
  sentPromptText,
} from "../turn.ts";

describe("prompt images", () => {
  it("keeps a new thread's images on that draft, including an image with no text", () => {
    assert.equal(promptImageKey("", "look at this", "chat-1"), "new-thread");
    assert.equal(promptImageKey("", "", "chat-1"), "new-thread");
    assert.equal(promptImageKey("chat-1", undefined, "chat-1"), "chat-1");
    assert.equal(promptImageKey("chat-2", "A", "chat-1"), "chat-2");
    assert.equal(sentPromptText("", "", "leftover"), "");
    assert.equal(sentPromptText("", "look at this", "leftover"), "look at this");
    assert.equal(sentPromptText("chat-2", "A", "leftover"), "A");
    assert.equal(sentPromptText("chat-1", undefined, "leftover"), null);
  });
});

describe("messagesForSend", () => {
  it("keeps the database copy when the screen is the empty prompt", () => {
    const disk = ["older", "reply"];
    assert.deepEqual(messagesForSend([], disk), disk);
    assert.deepEqual(messagesForSend(["on screen"], disk), ["on screen"]);
    assert.deepEqual(messagesForSend([], []), []);
    assert.deepEqual(messagesForSend([], null), []);
  });
});

describe("movedConversation", () => {
  const stored = {
    id: "chat-1",
    messages: [
      { role: "user", content: "one" },
      { role: "assistant", content: "two" },
      { role: "user", content: "three" },
      { role: "assistant", content: "four" },
    ],
    compaction: { summary: "earlier", through: 2 },
    context_usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
  };

  it("keeps the stored prefix, compaction, and usage when the screen is only the tail", () => {
    const moved = movedConversation(stored, stored.messages.slice(2));
    assert.deepEqual(moved.messages.map((message) => message.content), ["one", "two", "three", "four"]);
    assert.deepEqual(moved.compaction, stored.compaction);
    assert.deepEqual(moved.context_usage, stored.context_usage);
  });

  it("appends a newer on-screen row after the stored transcript", () => {
    const moved = movedConversation(stored, [
      ...stored.messages.slice(2),
      { role: "user", content: "five" },
    ]);
    assert.deepEqual(moved.messages.map((message) => message.content), ["one", "two", "three", "four", "five"]);
    assert.equal(moved.compaction?.summary, "earlier");
  });
});

describe("localTurnsToRejoin", () => {
  const live = [{ conversation_id: "chat-a" }, { conversation_id: "chat-b" }];

  it("rejoins a process turn the reloaded page has not marked yet", () => {
    assert.deepEqual(localTurnsToRejoin(["chat-a", "chat-c"], live, new Set(), new Map()), ["chat-a"]);
  });

  it("leaves a chat alone once this page is already listening to it", () => {
    assert.deepEqual(localTurnsToRejoin(["chat-a"], live, new Set(["chat-a"]), new Map()), []);
    assert.deepEqual(localTurnsToRejoin(["chat-b"], live, new Set(), new Map([["chat-b", {}]])), []);
  });

  it("does not mark a chat the process has already finished", () => {
    assert.deepEqual(localTurnsToRejoin(["chat-c"], live, new Set(), new Map()), []);
  });
});

describe("turnAppliesToChat", () => {
  it("only applies updates to the conversation that owns the turn", () => {
    assert.equal(turnAppliesToChat("chat-a", "chat-a"), true);
    assert.equal(turnAppliesToChat("chat-a", "chat-b"), false);
    assert.equal(turnAppliesToChat("chat-a", ""), false);
    assert.equal(turnAppliesToChat("", "chat-a"), false);
  });
});

describe("liveTurnMessages", () => {
  const live = [{ role: "assistant" as const, content: "still working" }];

  it("keeps the in-memory transcript for the project that owns the turn", () => {
    assert.deepEqual(
      liveTurnMessages({
        workspace: "/app/beta/",
        conversationId: "chat-b",
        runningWorkspace: "/app/Beta",
        runningId: "chat-b",
        live,
      }),
      live,
    );
  });

  it("uses the per-conversation live transcript when another chat is the foreground turn", () => {
    const other = [{ role: "user" as const, content: "from chat a" }];
    assert.deepEqual(
      liveTurnMessages({
        workspace: "/app/beta",
        conversationId: "chat-a",
        runningWorkspace: "/app/beta",
        runningId: "chat-b",
        live,
        liveByChat: new Map([["chat-a", { messages: other }]]),
      }),
      other,
    );
  });

  it("does not treat an empty live list as the saved transcript", () => {
    assert.deepEqual(
      liveTurnMessages({
        workspace: "/app/beta",
        conversationId: "chat-b",
        runningWorkspace: "/app/beta",
        runningId: "chat-b",
        live,
        liveByChat: new Map([["chat-b", { messages: [] }]]),
      }),
      live,
    );
  });

  it("keeps a chat's live transcript while another project is in front", () => {
    const alpha = [{ role: "assistant" as const, content: "alpha live" }];
    assert.deepEqual(
      liveTurnMessages({
        workspace: "/app/alpha",
        conversationId: "chat-a",
        runningWorkspace: "/app/beta",
        runningId: "chat-b",
        live,
        liveByChat: new Map([["chat-a", { messages: alpha }]]),
      }),
      alpha,
    );
  });

  it("keeps the chat on screen while the server list still has only the previous one", () => {
    assert.equal(
      hostedChatToOpen({ currentId: "new-chat", currentInRows: false, preferredId: "older-chat" }),
      "new-chat",
    );
    assert.equal(
      hostedChatToOpen({ currentId: "new-chat", currentInRows: true, preferredId: "older-chat" }),
      "older-chat",
    );
    assert.equal(hostedChatToOpen({ currentId: "", currentInRows: false, preferredId: "older-chat" }), "older-chat");
  });

  it("does not keep a settled or deleted chat just because its transcript is painted", () => {
    const rows = [
      { id: "settled", archived: true },
      { id: "older", archived: false },
    ];
    assert.deepEqual(
      chatKeptAfterReload({
        currentId: "settled",
        rows,
        preferredId: "older",
        painted: true,
        hosted: false,
      }),
      { want: "older", keep: false },
    );
    assert.deepEqual(
      chatKeptAfterReload({
        currentId: "settled",
        rows,
        preferredId: "older",
        painted: true,
        hosted: true,
        deleted: true,
      }),
      { want: "older", keep: false },
    );
    assert.deepEqual(
      chatKeptAfterReload({
        currentId: "fresh",
        rows,
        preferredId: "older",
        painted: true,
        hosted: true,
      }),
      { want: "fresh", keep: true },
    );
    assert.deepEqual(
      chatKeptAfterReload({
        currentId: "older",
        rows,
        preferredId: "older",
        painted: true,
        hosted: false,
      }),
      { want: "older", keep: true },
    );
  });

  it("does not let a disk read replace a live turn's prompt", () => {
    const disk = [{ role: "user" as const, content: "older" }];
    const live = [
      { role: "user" as const, content: "older" },
      { role: "user" as const, content: "new" },
    ];
    const diskWithReply = [
      { role: "user" as const, content: "older" },
      { role: "assistant" as const, content: "answer" },
    ];
    assert.equal(transcriptKeepingLiveTurn(disk, live, true), live);
    // An empty placeholder is not a newer transcript. The disk list still paints.
    assert.deepEqual(transcriptKeepingLiveTurn(diskWithReply, [], true), diskWithReply);
    assert.deepEqual(transcriptKeepingLiveTurn(diskWithReply, undefined, true), diskWithReply);
    assert.deepEqual(transcriptKeepingLiveTurn(disk, live, false), disk);
    const placeholder = [{ role: "assistant" as const, content: "" }];
    assert.deepEqual(transcriptKeepingLiveTurn(diskWithReply, placeholder, true), diskWithReply);
  });

  it("appends a suffix save and keeps the reply already painted", () => {
    const shown = [
      { role: "user" as const, content: "go" },
      {
        role: "assistant" as const,
        content: "working",
        tool_calls: [{ id: "1", name: "read_file", arguments: "{}" }],
      },
      { role: "assistant" as const, content: "done" },
    ];
    const suffix = [{ role: "tool" as const, tool_call_id: "1", content: "file body" }];
    const merged = mergeSavedTranscript(shown, suffix, 2);
    assert.equal(merged[0]?.content, "go");
    assert.equal(merged.some((message) => message.role === "tool" && message.content === "file body"), true);
    assert.equal(merged.some((message) => message.role === "assistant" && message.content === "done"), true);
    assert.equal(mergeSavedTranscript(shown, [], 2), shown);
  });

  it("does not apply a full-transcript save index to a painted tail", () => {
    const image = {
      id: "1",
      path: "/a.png",
      name: "a.png",
      mime: "image/png",
      width: 1,
      height: 1,
      resized: false,
    };
    const shown = [
      { role: "user" as const, content: "three" },
      { role: "assistant" as const, content: "four" },
      {
        role: "user" as const,
        content: "see this",
        images: [{ ...image, dataUrl: "data:image/png;base64,aaa", previewUrl: "blob:1" }],
      },
    ];
    const saved = [
      { role: "user" as const, content: "see this", images: [image] },
      { role: "tool" as const, tool_call_id: "1", content: "file body" },
    ];
    const merged = mergeSavedTranscript(shown, saved, 80);
    assert.deepEqual(
      merged.filter((message) => message.role === "user").map((message) => message.content),
      ["three", "see this"],
    );
    assert.equal(merged.at(-1)?.content, "file body");
    assert.equal(merged.find((message) => message.content === "see this")?.images?.[0]?.dataUrl, "data:image/png;base64,aaa");
  });

  it("does not paint a suffix prompt twice when the save index falls inside the painted tail", () => {
    const old = Array.from({ length: 48 }, (_, index) => ({
      role: (index % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: `old-${index}`,
    }));
    const prompt = { role: "user" as const, content: "new prompt" };
    const assistant = { role: "assistant" as const, content: "reply" };
    const shown = [...old, prompt, assistant];
    const incoming = [prompt, { ...assistant, model: "grok" }];
    const merged = mergeSavedTranscript(shown, incoming, 49);
    assert.equal(merged.length, 50);
    assert.equal(merged.filter((message) => message.content === "new prompt").length, 1);
    assert.equal(merged.filter((message) => message.content === "reply").length, 1);
    assert.equal(merged[0]?.content, "old-0");

    const storedPrefix = Array.from({ length: 49 }, (_, index) => ({
      role: (index % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: `stored-${index}`,
    }));
    const full = [...storedPrefix, prompt, assistant];
    const kept = mergeSavedTranscript(full, incoming, 49);
    assert.equal(kept.length, 51);
    assert.equal(kept.filter((message) => message.content === "new prompt").length, 1);
    assert.equal(kept[0]?.content, "stored-0");

    const doubled = [...old, prompt, prompt, assistant];
    const stored = [
      { role: "user" as const, content: "kept-on-disk" },
      ...old,
      prompt,
      { ...assistant, model: "grok" },
    ];
    const finished = mergeFinishedTranscript(doubled, stored);
    assert.equal(finished.filter((message) => message.content === "new prompt").length, 1);
    assert.equal(finished[0]?.content, "old-0");
    assert.equal(finished.some((message) => message.content === "kept-on-disk"), false);
    assert.equal(finished.at(-1)?.content, "reply");

    const differentModel = mergeSavedTranscript(
      [prompt, { ...assistant, model: "grok" }],
      [prompt, { ...assistant, model: "other" }],
      10,
    );
    assert.equal(differentModel.filter((message) => message.role === "assistant").length, 2);
  });

  it("aligns a saved suffix when the reply only adds reasoning or a tool row", () => {
    const old = Array.from({ length: 48 }, (_, index) => ({
      role: (index % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: `old-${index}`,
    }));
    const prompt = { role: "user" as const, content: "new prompt" };
    const assistant = { role: "assistant" as const, content: "reply" };
    const shown = [...old, prompt, assistant];

    const withReasoning = mergeSavedTranscript(
      shown,
      [prompt, { ...assistant, model: "grok", reasoning: "thought" }],
      49,
    );
    assert.equal(withReasoning.length, 50);
    assert.equal(withReasoning.filter((message) => message.content === "new prompt").length, 1);
    assert.equal(withReasoning.filter((message) => message.content === "reply").length, 1);
    assert.equal(withReasoning.find((message) => message.content === "reply")?.reasoning, undefined);

    const withThinking = mergeSavedTranscript(
      shown,
      [prompt, { ...assistant, thinking: [{ type: "thinking", thinking: "x", signature: "s" }] }],
      49,
    );
    assert.equal(withThinking.length, 50);
    assert.equal(withThinking.filter((message) => message.content === "new prompt").length, 1);
    assert.equal(withThinking.find((message) => message.content === "reply")?.thinking, undefined);

    const withItems = mergeSavedTranscript(
      shown,
      [prompt, { ...assistant, reasoning_items: [{ id: "r1" }] }],
      49,
    );
    assert.equal(withItems.length, 50);
    assert.equal(withItems.filter((message) => message.content === "new prompt").length, 1);
    assert.equal(withItems.find((message) => message.content === "reply")?.reasoning_items, undefined);

    const withTool = mergeSavedTranscript(
      shown,
      [
        prompt,
        { role: "tool" as const, tool_call_id: "1", content: "Error: the command did not finish." },
        { ...assistant, model: "grok" },
      ],
      49,
    );
    assert.equal(withTool.length, 51);
    assert.deepEqual(
      withTool.slice(-3).map((message) => message.role),
      ["user", "tool", "assistant"],
    );
    assert.equal(withTool.filter((message) => message.content === "new prompt").length, 1);
    assert.equal(
      withTool.filter((message) => message.role === "tool" && message.content === "Error: the command did not finish.").length,
      1,
    );
    assert.equal(withTool.filter((message) => message.content === "reply").length, 1);

    const calls = [{ id: "1", name: "read_file", arguments: "{}" }];
    const withCalls = mergeSavedTranscript(
      [...old, prompt, { ...assistant, tool_calls: calls }],
      [prompt, { ...assistant, model: "grok" }],
      49,
    );
    assert.equal(withCalls.filter((message) => message.content === "new prompt").length, 1);
    assert.equal(withCalls.some((message) => (message.tool_calls?.length ?? 0) > 0), true);
    assert.equal(
      withCalls.some((message) => message.role === "assistant" && message.content === "reply" && !message.tool_calls),
      true,
    );

    const differentReasoning = mergeSavedTranscript(
      [prompt, { ...assistant, reasoning: "one" }],
      [prompt, { ...assistant, reasoning: "two" }],
      10,
    );
    assert.equal(differentReasoning.filter((message) => message.role === "assistant").length, 2);
    const differentThinking = mergeSavedTranscript(
      [prompt, { ...assistant, thinking: [{ type: "thinking", thinking: "a", signature: "s" }] }],
      [prompt, { ...assistant, thinking: [{ type: "thinking", thinking: "b", signature: "s" }] }],
      10,
    );
    assert.equal(differentThinking.filter((message) => message.role === "assistant").length, 2);
  });

  it("keeps the painted tail and its picture when the saved reply only adds reasoning", () => {
    const image = {
      id: "1",
      path: "/a.png",
      name: "a.png",
      mime: "image/png",
      width: 1,
      height: 1,
      resized: false,
    };
    const old = Array.from({ length: 48 }, (_, index) => ({
      role: (index % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: `old-${index}`,
    }));
    const assistant = { role: "assistant" as const, content: "reply" };
    const live = [
      ...old,
      {
        role: "user" as const,
        content: "new prompt",
        images: [{ ...image, dataUrl: "data:image/png;base64,aaa", previewUrl: "blob:1" }],
      },
      assistant,
    ];
    const stored = [
      { role: "user" as const, content: "kept-on-disk" },
      ...old,
      { role: "user" as const, content: "new prompt", images: [image] },
      { ...assistant, model: "grok", reasoning: "thought" },
    ];
    const finished = mergeFinishedTranscript(live, stored);
    assert.equal(finished[0]?.content, "old-0");
    assert.equal(finished.some((message) => message.content === "kept-on-disk"), false);
    assert.equal(finished.filter((message) => message.content === "new prompt").length, 1);
    assert.equal(
      finished.find((message) => message.content === "new prompt")?.images?.[0]?.dataUrl,
      "data:image/png;base64,aaa",
    );
    assert.equal(finished.filter((message) => message.content === "reply").length, 1);
  });

  it("does not replay a repeated prompt that the painted head already overlaps", () => {
    const prompt = { role: "user" as const, content: "new prompt" };
    const merged = mergeSavedTranscript(
      [prompt, prompt],
      [prompt, prompt, { role: "assistant" as const, content: "reply", model: "grok" }],
      5,
    );
    assert.equal(merged.length, 3);
    assert.deepEqual(
      merged.map((message) => message.content),
      ["new prompt", "new prompt", "reply"],
    );

    const paintedReply = { role: "assistant" as const, content: "reply" };
    const savedReply = { ...paintedReply, model: "grok", reasoning: "thought" };
    const again = mergeSavedTranscript(
      [prompt, paintedReply, prompt, paintedReply],
      [prompt, savedReply, prompt, savedReply],
      10,
    );
    assert.equal(again.length, 4);
    assert.deepEqual(
      again.map((message) => message.content),
      ["new prompt", "reply", "new prompt", "reply"],
    );
  });

  it("keeps painted image urls when a full-list slice matches the saved prompt", () => {
    const image = {
      id: "1",
      path: "/a.png",
      name: "a.png",
      mime: "image/png",
      width: 1,
      height: 1,
      resized: false,
    };
    const stored = Array.from({ length: 49 }, (_, index) => ({
      role: (index % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: `stored-${index}`,
    }));
    const prompt = {
      role: "user" as const,
      content: "new prompt",
      images: [{ ...image, dataUrl: "data:image/png;base64,aaa", previewUrl: "blob:1" }],
    };
    const assistant = { role: "assistant" as const, content: "reply" };
    const merged = mergeSavedTranscript(
      [...stored, prompt, assistant],
      [
        { role: "user" as const, content: "new prompt", images: [image] },
        { ...assistant, model: "grok" },
      ],
      49,
    );
    assert.equal(merged.length, 51);
    assert.equal(merged.filter((message) => message.content === "new prompt").length, 1);
    assert.equal(merged[0]?.content, "stored-0");
    const kept = merged.find((message) => message.content === "new prompt")?.images?.[0];
    assert.equal(kept?.dataUrl, "data:image/png;base64,aaa");
    assert.equal(kept?.previewUrl, "blob:1");
    assert.equal(merged.find((message) => message.content === "reply")?.model, "grok");
  });

  it("does not let a shorter hosted transcript replace the prompt already on screen", () => {
    const shown = [
      { role: "user" as const, content: "create a asci lavalamp" },
      { role: "user" as const, content: "what can you see on this machine?" },
    ];
    const previous = [{ role: "user" as const, content: "create a asci lavalamp" }];
    assert.equal(mergeHostedTranscript(shown, previous), shown);
    assert.deepEqual(mergeHostedTranscript(previous, shown), shown);
    assert.deepEqual(mergeHostedTranscript([], previous), previous);
    assert.equal(mergeHostedTranscript(shown, []), shown);
  });

  it("ignores a saved transcript from another project or another chat", () => {
    const other = {
      workspace: "/app/alpha",
      conversationId: "chat-b",
      runningWorkspace: "/app/beta",
      runningId: "chat-b",
      live,
    };
    assert.equal(liveTurnMessages(other), null);
    assert.equal(liveTurnMessages({ ...other, workspace: "/app/beta", conversationId: "chat-a" }), null);
    assert.equal(liveTurnMessages({ ...other, workspace: "/app/beta", live: null }), null);
  });
});

describe("closeDanglingToolCalls", () => {
  it("adds a result for a tool call that never finished", () => {
    const closed = closeDanglingToolCalls([
      { role: "assistant", content: "", tool_calls: [{ id: "call-1", name: "run_command", arguments: "{}" }] },
    ]);
    assert.equal(closed.length, 2);
    assert.equal(closed[1]?.role, "tool");
    assert.equal(closed[1]?.tool_call_id, "call-1");
    assert.match(closed[1]?.content ?? "", /did not finish/);
  });

  it("leaves a transcript alone when every tool call has a result", () => {
    const messages = [
      { role: "assistant" as const, content: "", tool_calls: [{ id: "call-1", name: "run_command", arguments: "{}" }] },
      { role: "tool" as const, tool_call_id: "call-1", content: "ok" },
    ];
    assert.equal(closeDanglingToolCalls(messages), messages);
  });
});

describe("canPersistTurn", () => {
  it("persists the owning conversation unless it was deleted", () => {
    assert.equal(canPersistTurn("chat-a", new Set()), true);
    assert.equal(canPersistTurn("chat-a", new Set(["chat-b"])), true);
    assert.equal(canPersistTurn("chat-a", new Set(["chat-a"])), false);
    assert.equal(canPersistTurn("", new Set()), false);
  });
});

describe("per-conversation drafts", () => {
  it("keeps drafts isolated by chat id", () => {
    let drafts = setDraftForChat({}, "a", "hello a");
    drafts = setDraftForChat(drafts, "b", "hello b");
    assert.equal(draftForChat(drafts, "a"), "hello a");
    assert.equal(draftForChat(drafts, "b"), "hello b");
    assert.equal(draftForChat(drafts, "c"), "");
  });

  it("clears an empty draft for that chat only", () => {
    let drafts = setDraftForChat({}, "a", "keep");
    drafts = setDraftForChat(drafts, "b", "drop");
    drafts = setDraftForChat(drafts, "b", "");
    assert.equal(draftForChat(drafts, "a"), "keep");
    assert.equal(draftForChat(drafts, "b"), "");
    assert.equal(Object.hasOwn(drafts, "b"), false);
  });

  it("moves the unsaved new-chat draft onto the conversation that sends it", () => {
    const drafts = setDraftForChat({ a: "keep" }, "", "just sent");
    const claimed = claimDraftForChat(drafts, "new-id", (text) => !text);
    assert.equal(draftForChat(claimed, "new-id"), "just sent");
    assert.equal(draftForChat(claimed, ""), "");
    assert.equal(draftForChat(claimed, "a"), "keep");
    assert.equal("" in claimed, false);
  });

  it("drops an empty new-chat draft instead of planting it on the new conversation", () => {
    const claimed = claimDraftForChat({ "": "" }, "new-id", (text) => !text);
    assert.equal("" in claimed, false);
    assert.equal("new-id" in claimed, false);
  });

  it("forgets only the unsaved new-chat draft", () => {
    const next = forgetUnsavedDraft({ "": "sent prompt", a: "keep" });
    assert.equal("" in next, false);
    assert.equal(next.a, "keep");
    const kept = { a: "keep" };
    assert.equal(forgetUnsavedDraft(kept), kept);
  });
});

describe("providerRetryStatus", () => {
  it("labels a provider outage the same way the Rust turn does", () => {
    assert.equal(providerRetryStatus(1), "The model is unavailable. Retry 1…");
    assert.equal(providerRetryStatus(4), "The model is unavailable. Retry 4…");
    assert.equal(providerRetryStatus(0), "The model is unavailable. Retry 1…");
    assert.equal(isProviderRetryStatus(providerRetryStatus(2)), true);
    assert.equal(isProviderRetryStatus("Thinking…"), false);
    assert.equal(activityFromTurnStatus(null), null);
    assert.equal(activityFromTurnStatus("  "), null);
    assert.deepEqual(activityFromTurnStatus(providerRetryStatus(2)), {
      kind: "tool",
      label: "The model is unavailable. Retry 2…",
    });
  });
});

describe("isEmptyCompletion", () => {
  it("treats whitespace-only text with no tool calls as empty", () => {
    assert.equal(isEmptyCompletion("", []), true);
    assert.equal(isEmptyCompletion("   ", []), true);
    assert.equal(isEmptyCompletion("ok", []), false);
    assert.equal(isEmptyCompletion("", [{ id: "1" }]), false);
  });
});

describe("turnFailureMessage", () => {
  it("keeps the API error in the transcript so the turn is not a silent stop", () => {
    const msg = turnFailureMessage("xAI error 503: unavailable");
    assert.equal(msg.role, "assistant");
    assert.match(String(msg.content), /xAI error 503/);
    assert.equal(msg.error, true);
  });
});

describe("unseen finished chats", () => {
  it("marks a reply that finished while the user was looking elsewhere", () => {
    const marked = markUnseenFinished(new Set(), "chat-a", {
      aborted: false,
      failed: false,
      looking: false,
      queued: false,
    });
    assert.equal(marked.has("chat-a"), true);
    assert.equal(markUnseenFinished(marked, "chat-a", { aborted: false, failed: false, looking: false, queued: false }), marked);
  });

  it("does not mark the chat the user is already reading, a stop, a failure, or a queued follow-up", () => {
    const none = new Set<string>();
    const opts = { aborted: false, failed: false, looking: false, queued: false };
    assert.equal(markUnseenFinished(none, "chat-a", { ...opts, looking: true }), none);
    assert.equal(markUnseenFinished(none, "chat-a", { ...opts, aborted: true }), none);
    assert.equal(markUnseenFinished(none, "chat-a", { ...opts, failed: true }), none);
    assert.equal(markUnseenFinished(none, "chat-a", { ...opts, queued: true }), none);
    assert.equal(markUnseenFinished(none, "", opts), none);
  });

  it("clears the mark when that conversation is opened", () => {
    const marked = new Set(["chat-a", "chat-b"]);
    const next = clearUnseenFinished(marked, "chat-a");
    assert.equal(next.has("chat-a"), false);
    assert.equal(next.has("chat-b"), true);
    assert.equal(clearUnseenFinished(next, "chat-a"), next);
  });
});

describe("commitPartialReply", () => {
  const history = [
    { role: "user" as const, content: "fix the login" },
    { role: "assistant" as const, content: "Done earlier." },
    { role: "user" as const, content: "now the header" },
  ];

  it("keeps the sent message and saves the reply that was still streaming", () => {
    const next = commitPartialReply(history, { text: "Looking at the header", reasoning: "Check the nav" });
    assert.equal(next[2]?.content, "now the header");
    assert.equal(next[3]?.role, "assistant");
    assert.equal(next[3]?.content, "Looking at the header");
    assert.equal(next[3]?.reasoning, "Check the nav");
    assert.equal(next.length, 4);
  });

  it("saves reasoning when the answer text has not started", () => {
    const next = commitPartialReply(history, { text: "", reasoning: "Still thinking" });
    assert.equal(next[3]?.content, "");
    assert.equal(next[3]?.reasoning, "Still thinking");
  });

  it("leaves the transcript alone when nothing was received yet", () => {
    assert.equal(commitPartialReply(history, { text: "", reasoning: "" }), history);
    assert.equal(commitPartialReply(history, { text: "   ", reasoning: "  " }), history);
  });

  it("does not add a reply the saved transcript already has", () => {
    const saved = [
      ...history,
      { role: "assistant" as const, content: "Settings is now grouped panels." },
    ];
    assert.equal(
      commitPartialReply(saved, { text: "Settings is now grouped panels.", reasoning: "" }),
      saved,
    );
    assert.equal(replyCoversStream(saved, "Settings is now grouped panels."), true);
  });

  it("keeps a reply that is still only in the live buffer", () => {
    const tools = [
      ...history,
      { role: "assistant" as const, content: "Reading the settings.", tool_calls: [{ id: "1", name: "read_file", arguments: "{}" }] },
      { role: "tool" as const, tool_call_id: "1", content: "file" },
    ];
    assert.equal(replyCoversStream(tools, "Settings is now grouped panels."), false);
    const next = commitPartialReply(tools, { text: "Settings is now grouped panels." });
    assert.equal(next.length, tools.length + 1);
    assert.equal(next[next.length - 1]?.content, "Settings is now grouped panels.");
  });

  it("does not let an earlier sentence cover the final reply", () => {
    const mid = [
      ...history,
      { role: "assistant" as const, content: "Reading the settings." },
    ];
    assert.equal(replyCoversStream(mid, "Settings is now grouped panels."), false);
  });

  it("treats a saved reply that already starts with the buffer as the same text", () => {
    const saved = [
      ...history,
      { role: "assistant" as const, content: "Settings is now grouped panels." },
    ];
    assert.equal(replyCoversStream(saved, "Settings is now"), true);
    assert.equal(commitPartialReply(saved, { text: "Settings is now" }), saved);
  });

  it("extends the open reply when the buffer has more than the snapshot", () => {
    const partial = [...history, { role: "assistant" as const, content: "Settings is" }];
    const next = commitPartialReply(partial, { text: "Settings is now grouped panels." });
    assert.equal(next.length, partial.length);
    assert.equal(next[next.length - 1]?.content, "Settings is now grouped panels.");
  });

  it("keeps the saved answer when the live list is only the tool round", () => {
    const lookUp = { role: "assistant" as const, content: "I'll look it up.", tool_calls: [{ id: "1", name: "read_file", arguments: "{}" }] };
    const file = { role: "tool" as const, tool_call_id: "1", content: "file" };
    const live = [...history, lookUp, file, { role: "tool" as const, tool_call_id: "2", content: "local" }];
    const stored = [...history, lookUp, file, { role: "assistant" as const, content: "Status is stored on the sample row." }];
    assert.equal(mergeFinishedTranscript(live, stored).at(-1)?.content, "Status is stored on the sample row.");
  });

  it("paints the saved reply when the live list is the same length but empty", () => {
    const live = [...history, { role: "assistant" as const, content: "" }];
    const stored = [...history, { role: "assistant" as const, content: "Settings is now grouped panels." }];
    assert.equal(mergeFinishedTranscript(live, stored).at(-1)?.content, "Settings is now grouped panels.");
    assert.equal(mergeFinishedTranscript(stored, live).at(-1)?.content, "Settings is now grouped panels.");
  });

  it("does not clear a reply that is still only in the buffer", () => {
    assert.equal(messagesShowStream(history, "Looking at the header"), false);
    const saved = [...history, { role: "assistant" as const, content: "Looking at the header" }];
    assert.equal(messagesShowStream(saved, "Looking at the header"), true);
    const tools = [
      ...history,
      { role: "assistant" as const, content: "Reading the settings.", tool_calls: [{ id: "1", name: "read_file", arguments: "{}" }] },
      { role: "tool" as const, tool_call_id: "1", content: "file" },
    ];
    assert.equal(messagesShowStream(tools, "Reading the settings."), true);
    assert.equal(messagesShowStream(tools, "Reading"), false);
    assert.equal(messagesShowStream(tools, "Settings is now grouped panels."), false);
  });

  it("keeps a longer saved transcript when an older tool save arrives late", () => {
    const withReply = [
      ...history,
      { role: "assistant" as const, content: "Reading the settings." },
      { role: "tool" as const, content: "file" },
      { role: "assistant" as const, content: "Settings is now grouped panels." },
    ];
    const toolSave = withReply.slice(0, -1);
    assert.deepEqual(mergeHostedTranscript(withReply, toolSave), withReply);
    assert.deepEqual(mergeHostedTranscript(toolSave, withReply), withReply);
  });

  it("keeps the concluding reply when a longer tool save arrives after it", () => {
    const narration = {
      role: "assistant" as const,
      content: "I'll look at the header.",
      tool_calls: [{ id: "1", name: "read_file", arguments: "{}" }],
    };
    const file = { role: "tool" as const, tool_call_id: "1", content: "file" };
    const reply = { role: "assistant" as const, content: "The header is fixed." };
    const withReply = [...history, narration, reply];
    const toolSave = [...history, narration, file, { role: "tool" as const, tool_call_id: "2", content: "more" }];
    const merged = mergeHostedTranscript(withReply, toolSave);
    assert.equal(merged.at(-1)?.content, "The header is fixed.");
    assert.equal(merged.some((message) => message.role === "tool" && message.content === "more"), true);
    assert.equal(mergeHostedTranscript(toolSave, withReply).at(-1)?.content, "The header is fixed.");
  });

  it("does not hang the previous answer on a new prompt", () => {
    const shown = [...history, { role: "user" as const, content: "and the footer" }];
    const previous = [...history, { role: "assistant" as const, content: "The header is fixed." }];
    assert.equal(mergeHostedTranscript(shown, previous).at(-1)?.content, "and the footer");
  });

  it("paints the saved reply when the live tool list is longer and would be what a restart loads", () => {
    const narration = {
      role: "assistant" as const,
      content: "I'll look at the header.",
      tool_calls: [{ id: "1", name: "read_file", arguments: "{}" }],
    };
    const file = { role: "tool" as const, tool_call_id: "1", content: "file" };
    const reply = { role: "assistant" as const, content: "The header is fixed." };
    const done = [...history, narration, file, reply];
    const painted = [
      ...done.slice(0, -1),
      { role: "tool" as const, tool_call_id: "2", content: "local only" },
      { role: "tool" as const, tool_call_id: "3", content: "still local" },
    ];
    const finished = mergeFinishedTranscript(commitPartialReply(done, { text: "" }), painted);
    assert.equal(finished.at(-1)?.content, "The header is fixed.");
    assert.equal(finished.some((message) => message.content === "local only"), true);
    assert.equal(
      transcriptItems(finished).some((item) => item.kind === "assistant" && item.content === "The header is fixed."),
      true,
    );
    assert.equal(mergeFinishedTranscript(painted, done).at(-1)?.content, "The header is fixed.");
    // A dangling tool result can land after the answer. The answer still has to survive.
    const buried = [...done, { role: "tool" as const, tool_call_id: "9", content: "dangling" }];
    const kept = mergeFinishedTranscript(buried, painted);
    assert.equal(
      kept.some((message) => message.role === "assistant" && message.content === "The header is fixed."),
      true,
    );
  });

  it("keeps a reply that was folded onto the tool-calling message when a longer tool save arrives", () => {
    const narration = {
      role: "assistant" as const,
      content: "I'll look at the header.",
      tool_calls: [{ id: "1", name: "grep", arguments: "{}" }],
    };
    const extended = {
      ...narration,
      content: "I'll look at the header.\n\nThe header is fixed.",
    };
    const toolSave = [
      ...history,
      narration,
      { role: "tool" as const, tool_call_id: "1", content: "file" },
      { role: "tool" as const, tool_call_id: "2", content: "more" },
    ];
    const folded = [...history, extended];
    for (const merged of [mergeHostedTranscript(folded, toolSave), mergeHostedTranscript(toolSave, folded)]) {
      assert.equal(
        merged.some((message) => String(message.content).includes("The header is fixed.")),
        true,
      );
    }
    assert.equal(
      mergeFinishedTranscript(toolSave, folded).some((message) =>
        String(message.content).includes("The header is fixed."),
      ),
      true,
    );
  });

  it("does not drop a concluding reply when the longer list ends on reasoning only", () => {
    const longer = [
      ...history,
      { role: "assistant" as const, content: "", reasoning: "Checked the tools." },
      { role: "tool" as const, tool_call_id: "1", content: "file" },
      { role: "tool" as const, tool_call_id: "2", content: "more" },
    ];
    const withAnswer = [...history, { role: "assistant" as const, content: "The header is fixed." }];
    for (const merged of [
      mergeHostedTranscript(withAnswer, longer),
      mergeHostedTranscript(longer, withAnswer),
      mergeFinishedTranscript(longer, withAnswer),
      mergeFinishedTranscript(withAnswer, longer),
    ]) {
      assert.equal(
        merged.some((message) => message.content === "The header is fixed."),
        true,
      );
    }
  });

  it("does not let a quiet tool update stand in for the concluding reply", () => {
    const longer = [
      ...history,
      {
        role: "assistant" as const,
        content: "Updated the plan.",
        tool_calls: [{ id: "t", name: "todo_write", arguments: "{}" }],
      },
      { role: "tool" as const, tool_call_id: "1", content: "file" },
      { role: "tool" as const, tool_call_id: "2", content: "more" },
    ];
    const withAnswer = [...history, { role: "assistant" as const, content: "The header is fixed." }];
    assert.equal(
      mergeFinishedTranscript(longer, withAnswer).some((message) => message.content === "The header is fixed."),
      true,
    );
    assert.equal(
      mergeHostedTranscript(longer, withAnswer).some((message) => message.content === "The header is fixed."),
      true,
    );
  });

  it("keeps a painted tail when the finish reload still has the deferred prefix", () => {
    const image = {
      id: "1",
      path: "/a.png",
      name: "a.png",
      mime: "image/png",
      width: 1,
      height: 1,
      resized: false,
    };
    const tail = [
      { role: "user" as const, content: "three" },
      { role: "assistant" as const, content: "four" },
      {
        role: "user" as const,
        content: "five",
        images: [{ ...image, dataUrl: "data:image/png;base64,aaa", previewUrl: "blob:1" }],
      },
    ];
    const stored = [
      { role: "user" as const, content: "one" },
      { role: "assistant" as const, content: "two" },
      ...tail.slice(0, 2),
      { role: "user" as const, content: "five", images: [image] },
      { role: "assistant" as const, content: "done" },
    ];
    const merged = mergeFinishedTranscript(tail, stored);
    assert.deepEqual(
      merged.map((message) => message.content),
      ["three", "four", "five", "done"],
    );
    assert.equal(merged.find((message) => message.content === "five")?.images?.[0]?.dataUrl, "data:image/png;base64,aaa");
  });

  it("does not keep a duplicated tail when the database has one copy of the turn", () => {
    const tail = [
      { role: "user" as const, content: "three" },
      { role: "assistant" as const, content: "four" },
    ];
    const turn = [
      { role: "user" as const, content: "five" },
      { role: "tool" as const, tool_call_id: "1", content: "file" },
      { role: "assistant" as const, content: "done" },
    ];
    const stored = [{ role: "assistant" as const, content: "older" }, ...tail, ...turn];
    const duplicated = [...tail, turn[0]!, ...turn];
    const merged = mergeFinishedTranscript(duplicated, stored);
    assert.deepEqual(
      merged.filter((message) => message.role === "user").map((message) => message.content),
      ["three", "five"],
    );
    assert.equal(merged[0]?.content, "three");
    assert.equal(merged.some((message) => message.content === "older"), false);
    assert.equal(merged.some((message) => message.role === "tool" && message.content === "file"), true);
    assert.equal(merged.at(-1)?.content, "done");
  });

  it("still takes the stored ending when the screen already has the prefix", () => {
    const live = [
      { role: "user" as const, content: "one" },
      { role: "assistant" as const, content: "two" },
    ];
    const stored = [...live, { role: "user" as const, content: "three" }, { role: "assistant" as const, content: "four" }];
    const merged = mergeFinishedTranscript(live, stored);
    assert.equal(merged[0]?.content, "one");
    assert.equal(merged.at(-1)?.content, "four");
  });

  it("keeps a later reply when the longer list only has the narration the other list also has", () => {
    const longer = [
      ...history,
      { role: "assistant" as const, content: "I'll look at the header." },
      { role: "tool" as const, tool_call_id: "1", content: "file" },
      { role: "tool" as const, tool_call_id: "2", content: "more" },
    ];
    const withAnswer = [
      ...history,
      { role: "assistant" as const, content: "I'll look at the header." },
      { role: "assistant" as const, content: "The header is fixed." },
    ];
    const merged = mergeHostedTranscript(withAnswer, longer);
    assert.equal(merged.some((message) => message.content === "The header is fixed."), true);
    assert.equal(merged.some((message) => message.role === "tool" && message.content === "more"), true);
    assert.equal(
      mergeFinishedTranscript(longer, withAnswer).some((message) => message.content === "The header is fixed."),
      true,
    );
  });
});

describe("skipToolIfAborted", () => {
  it("lets tools run while the turn is live", () => {
    const ac = new AbortController();
    assert.equal(skipToolIfAborted(ac.signal), null);
  });

  it("skips remaining tools after stop", () => {
    const ac = new AbortController();
    ac.abort();
    assert.equal(skipToolIfAborted(ac.signal), "Skipped: stopped.");
  });
});

describe("per-conversation pending queue", () => {
  it("keeps queued messages isolated by chat id", () => {
    let pending = enqueuePending({}, "a", "first a");
    pending = enqueuePending(pending, "b", "first b");
    pending = enqueuePending(pending, "a", "second a");
    assert.deepEqual(pendingForChat(pending, "a"), [{ text: "first a" }, { text: "second a" }]);
    assert.deepEqual(pendingForChat(pending, "b"), [{ text: "first b" }]);
    assert.deepEqual(pendingForChat(pending, "c"), []);
  });

  it("ignores blank messages and missing chat ids", () => {
    assert.deepEqual(enqueuePending({}, "a", "   "), {});
    assert.deepEqual(enqueuePending({}, "", "hello"), {});
  });

  it("trims queued text and keeps attached images", () => {
    const image = {
      id: "img-1",
      path: "/tmp/a.jpg",
      name: "a.jpg",
      mime: "image/jpeg",
      width: 10,
      height: 10,
      resized: false,
    };
    const pending = enqueuePending({}, "a", "  hello  ", [image]);
    assert.deepEqual(pendingForChat(pending, "a"), [{ text: "hello", images: [image] }]);
    assert.deepEqual(pendingForChat(enqueuePending({}, "a", "  ", [image]), "a"), [
      { text: "", images: [image] },
    ]);
  });

  it("removes a queued message by index", () => {
    let pending = enqueuePending({}, "a", "one");
    pending = enqueuePending(pending, "a", "two");
    pending = enqueuePending(pending, "a", "three");
    pending = removePending(pending, "a", 1);
    assert.deepEqual(pendingForChat(pending, "a"), [{ text: "one" }, { text: "three" }]);
  });

  it("drops the chat key when the last pending message is removed", () => {
    let pending = enqueuePending({}, "a", "only");
    pending = enqueuePending(pending, "b", "keep");
    pending = removePending(pending, "a", 0);
    assert.equal(Object.hasOwn(pending, "a"), false);
    assert.deepEqual(pendingForChat(pending, "b"), [{ text: "keep" }]);
  });

  it("dequeues the oldest message first", () => {
    let pending = enqueuePending({}, "a", "one");
    pending = enqueuePending(pending, "a", "two");
    const first = dequeuePending(pending, "a");
    assert.equal(first.item?.text, "one");
    assert.deepEqual(pendingForChat(first.pending, "a"), [{ text: "two" }]);
    const second = dequeuePending(first.pending, "a");
    assert.equal(second.item?.text, "two");
    assert.equal(Object.hasOwn(second.pending, "a"), false);
    const empty = dequeuePending(second.pending, "a");
    assert.equal(empty.item, null);
  });

  it("only continues the conversation whose turn just finished", () => {
    let pending = enqueuePending({}, "finished", "next on finished");
    pending = enqueuePending(pending, "other", "stays on other");
    const fromFinished = takeNextPending(pending, "finished");
    assert.equal(fromFinished.chatId, "finished");
    assert.equal(fromFinished.item?.text, "next on finished");
    assert.deepEqual(pendingForChat(fromFinished.pending, "other"), [{ text: "stays on other" }]);
    const none = takeNextPending(fromFinished.pending, "finished");
    assert.equal(none.chatId, null);
    assert.equal(none.item, null);
    assert.deepEqual(pendingForChat(none.pending, "other"), [{ text: "stays on other" }]);
  });

  it("queues a send only while that same conversation is running", () => {
    assert.equal(shouldQueueForChat("chat-a", "chat-a"), true);
    assert.equal(shouldQueueForChat("chat-a", "chat-b"), false);
    assert.equal(shouldQueueForChat("", "chat-b"), false);
  });

  it("queues a background chat while another chat is in front", () => {
    const active = new Set(["side"]);
    assert.equal(chatShouldQueue(active, "side"), true);
    assert.equal(chatShouldQueue(active, "front"), false);
    assert.equal(chatShouldQueue(active, ""), false);
  });

  it("does not restart the turn clock when a message lands between tool calls", () => {
    let running = patchRunningTurn({}, "chat-a", { activity: null, startedAt: 1_000 });
    running = patchRunningTurn(running, "chat-a", { activity: { kind: "tool", label: "Read a.ts" } });
    // The model writes between tool batches. That used to stamp the clock again.
    running = patchRunningTurn(running, "chat-a", { activity: null });
    running = patchRunningTurn(running, "chat-a", {
      activity: { kind: "tool", label: "Run tests" },
      startedAt: 9_000,
    });
    assert.equal(running["chat-a"]?.startedAt, 1_000);
    assert.equal(runningTurnStartedAt(running, "chat-a"), 1_000);
    // A reload can still put the original, earlier start back.
    const restored = patchRunningTurn(running, "chat-a", { startedAt: 400 });
    assert.equal(restored["chat-a"]?.startedAt, 400);
    assert.equal(keepTurnStartedAt(0, 1_000), 1_000);
    assert.equal(patchRunningTurn({}, "chat-b", { startedAt: 50 })["chat-b"]?.startedAt, 50);
  });

  it("keeps the running map when a tool tick repeats the same label", () => {
    const running = {
      "chat-a": { activity: { kind: "tool" as const, label: "Read a.ts" }, startedAt: 10 },
    };
    assert.equal(patchRunningTurn(running, "chat-a", { activity: { kind: "tool", label: "Read a.ts" } }), running);
    const next = patchRunningTurn(running, "chat-a", { activity: { kind: "tool", label: "Edit a.ts" } });
    assert.notEqual(next, running);
    assert.equal(next["chat-a"]?.activity?.kind, "tool");
    assert.equal(patchRunningTurn(running, "chat-a", { todo: { done: 1, total: 2 } })["chat-a"]?.todo?.total, 2);
    const withTodo = patchRunningTurn(running, "chat-a", { todo: { done: 1, total: 2 } });
    assert.equal(patchRunningTurn(withTodo, "chat-a", { todo: { done: 1, total: 2 } }), withTodo);
  });

  it("keeps every live turn running when a second chat becomes foreground", () => {
    const running = {
      "chat-a": { activity: { kind: "tool" as const, label: "Read a.ts" }, startedAt: 10 },
      "chat-b": { activity: null, startedAt: 20 },
    };
    assert.equal(chatHasRunningTurn(running, "chat-a"), true);
    assert.equal(chatHasRunningTurn(running, "chat-b"), true);
    assert.equal(chatHasRunningTurn(running, "chat-c"), false);
    assert.equal(chatHasRunningTurn({}, "chat-a"), false);
    assert.equal(runningTurnStartedAt(running, "chat-a"), 10);
    assert.equal(runningTurnStartedAt(running, "chat-c"), 0);
  });

  it("clears the composer thinking state when the open chat is idle", () => {
    const running = {
      "chat-a": { activity: null, startedAt: 10 },
    };
    assert.equal(foregroundRunningId(running, "chat-a"), "chat-a");
    assert.equal(foregroundRunningId(running, "chat-b"), "");
    assert.equal(foregroundRunningId(running, ""), "");
    assert.equal(foregroundRunningId(null, "chat-a"), "");
  });

  it("restores each chat's model, thinking, context, and permission", () => {
    const models = [
      {
        id: "grok-4.6",
        efforts: [{ id: "high" }, { id: "low" }],
        context_windows: [256000, 500000],
        context_window: 256000,
      },
      {
        id: "grok-4.7",
        efforts: [{ id: "high" }, { id: "medium" }],
        context_windows: [256000, 1000000],
        context_window: 256000,
      },
    ];
    const fallback = { model: "grok-4.7", effort: "high", contextWindow: 256000, permission: "ask" };
    assert.deepEqual(
      composerSettingsForChat(
        { model: "grok-4.6", effort: "low", contextWindow: 500000, permission: "read-only" },
        models,
        fallback,
      ),
      { model: "grok-4.6", effort: "low", contextWindow: 500000, permission: "read-only" },
    );
    assert.deepEqual(composerSettingsForChat({}, models, fallback), fallback);
    assert.deepEqual(
      composerSettingsForChat({ model: "missing", effort: "max", contextWindow: 128000, permission: "nope" }, models, fallback),
      { model: "grok-4.7", effort: "high", contextWindow: 256000, permission: "ask" },
    );
  });

  it("uses the composer chip on a new chat and the saved model after a reply", () => {
    const user = [{ role: "user" }];
    const replied = [...user, { role: "assistant" }];
    assert.equal(modelForTurn(user, "grok-4.6", "claude-haiku-4-5"), "claude-haiku-4-5");
    assert.equal(modelForTurn([], "grok-4.6", "claude-haiku-4-5"), "claude-haiku-4-5");
    assert.equal(modelForTurn(replied, "grok-4.6", "claude-haiku-4-5"), "grok-4.6");
    assert.equal(modelForTurn(replied, "", "claude-haiku-4-5"), "claude-haiku-4-5");
    assert.equal(modelForTurn(user, null, "  "), "");
  });

  it("sends the chip on an unanswered chat even when the row still has the previous model", () => {
    const models = [
      { id: "grok-4.6", efforts: [{ id: "high" }], context_windows: [256000], context_window: 256000 },
      { id: "claude-haiku-4-5", efforts: [{ id: "high" }], context_windows: [200000], context_window: 200000 },
    ];
    const chip = { model: "claude-haiku-4-5", effort: "high", contextWindow: 200000, permission: "ask" };
    const stored = { model: "grok-4.6", effort: "high", contextWindow: 256000, permission: "ask" };
    const unanswered = [{ role: "user" }];
    const chosen = modelForTurn(unanswered, stored.model, chip.model);
    assert.equal(
      composerSettingsForChat({ ...stored, model: null }, models, { ...chip, model: chosen }).model,
      "claude-haiku-4-5",
    );
    assert.equal(
      composerSettingsForChat(
        { ...stored, model: modelForTurn([...unanswered, { role: "assistant" }], stored.model, chip.model) },
        models,
        chip,
      ).model,
      "grok-4.6",
    );
  });

  it("opens a running chat on the model its turn is sending, not the row copied from the previous chat", () => {
    const known = { model: "minimax-m2", effort: "high", contextWindow: 200000, permission: "ask" };
    const saved = { model: "grok-4.7", effort: "low", contextWindow: 256000, permission: "read-only" };
    assert.deepEqual(composerRowForOpen(known, saved, "grok-4.7"), {
      model: "grok-4.7",
      effort: "low",
      contextWindow: 256000,
      permission: "read-only",
    });
    assert.equal(composerRowForOpen(known, null, "  grok-4.7  ").model, "grok-4.7");
    assert.deepEqual(composerRowForOpen(known, saved, ""), {
      model: "grok-4.7",
      effort: "low",
      contextWindow: 256000,
      permission: "read-only",
    });
    assert.equal(composerRowForOpen(known, { model: null }, "").model, "minimax-m2");
    assert.equal(composerRowForOpen(null, null, "").model, undefined);
  });

  it("keeps the opened chat's model when the chip still names the conversation just left", () => {
    const left = { model: "grok-4.7", effort: "high", contextWindow: 256000, permission: "ask" };
    const opened = { model: "claude-sonnet-4-5", effort: "low", contextWindow: 200000, permission: "ask" };
    const foreignChip = turnModelForOpenedChat("grok-4.7", false);
    assert.equal(foreignChip, "");
    assert.equal(composerRowForOpen(left, opened, foreignChip).model, "claude-sonnet-4-5");
    assert.equal(composerRowForOpen(opened, null, foreignChip).model, "claude-sonnet-4-5");
    assert.equal(turnModelForOpenedChat("  grok-4.7  ", true), "grok-4.7");
    assert.equal(composerRowForOpen(left, opened, turnModelForOpenedChat("grok-4.7", true)).model, "grok-4.7");
  });

  it("does not store another conversation's model when that chip is selected", () => {
    const user = [{ role: "user" }];
    const replied = [...user, { role: "assistant" }];
    assert.equal(modelIdForPersist(user, "grok-4.7", "claude-sonnet-4-5", false), "grok-4.7");
    assert.equal(modelIdForPersist(replied, "claude-sonnet-4-5", "grok-4.7", true), "claude-sonnet-4-5");
    assert.equal(modelIdForPersist(user, "grok-4.6", "claude-haiku-4-5", true), "claude-haiku-4-5");
    assert.equal(modelIdForPersist(user, "", "claude-haiku-4-5", false), null);
    assert.equal(modelIdForPersist(replied, "", "claude-haiku-4-5", false), null);
    assert.equal(modelIdForPersist(user, "  ", "  MiniMax-M3  ", true), "MiniMax-M3");
  });

  it("keeps a chat's thinking level only when the model offers it", () => {
    const efforts = [{ id: "high" }, { id: "medium" }, { id: "low" }];
    assert.equal(effortForModel("low", efforts, "high"), "low");
    assert.equal(effortForModel("  ", efforts, "medium"), "medium");
    assert.equal(effortForModel("max", efforts, "nope"), "high");
    assert.equal(effortForModel("", [], "high"), "");
  });

  it("defaults Grok 5 Beta to medium and carries xhigh over as max", () => {
    const efforts = ["low", "medium", "high", "max"].map((id) => ({ id }));
    assert.equal(effortForModel("", efforts, "", "grok-5-beta"), "medium");
    assert.equal(effortForModel("nope", efforts, "", "grok-5-beta"), "medium");
    assert.equal(effortForModel("high", efforts, "low", "grok-5-beta"), "high");
    assert.equal(effortForModel("xhigh", efforts, "xhigh", "grok-5-beta"), "max");
    assert.equal(effortForModel("none", efforts, "", "grok-5-beta"), "low");
    assert.equal(effortForModel("", efforts, "", "grok-4.7"), "low");
    const fallback = { model: "grok-5-beta", effort: "", contextWindow: 0, permission: "ask" };
    assert.equal(composerSettingsForChat(null, [{ id: "grok-5-beta", efforts }], fallback).effort, "medium");
  });

  it("updates one queued message and keeps its place", () => {
    let pending = enqueuePending({}, "a", "one");
    pending = enqueuePending(pending, "a", "two");
    pending = enqueuePending(pending, "a", "three");
    const saved = updatePending(pending, "a", 1, "  two edited  ");
    assert.equal(saved.saved, true);
    assert.deepEqual(pendingForChat(saved.pending, "a"), [
      { text: "one" },
      { text: "two edited" },
      { text: "three" },
    ]);
    const blank = updatePending(pending, "a", 1, "   ");
    assert.equal(blank.saved, false);
    assert.deepEqual(pendingForChat(blank.pending, "a"), pendingForChat(pending, "a"));
  });

  it("holds the queue while the next message or a middle one is being edited", () => {
    assert.equal(pendingEditBlocksSend(1, 0), true);
    assert.equal(pendingEditBlocksSend(3, 0), true);
    assert.equal(pendingEditBlocksSend(3, 1), true);
    assert.equal(pendingEditBlocksSend(3, 2), false);
    assert.equal(pendingEditBlocksSend(2, 1), false);
    assert.equal(pendingEditBlocksSend(3, null), false);
    assert.equal(pendingEditBlocksSend(3, 4), false);
  });

  it("does not send the next message while a middle edit is open", () => {
    let pending = enqueuePending({}, "a", "first");
    pending = enqueuePending(pending, "a", "middle");
    pending = enqueuePending(pending, "a", "last");
    const held = takeNextPending(pending, "a", { chatId: "a", index: 1 });
    assert.equal(held.item, null);
    assert.deepEqual(pendingForChat(held.pending, "a"), [
      { text: "first" },
      { text: "middle" },
      { text: "last" },
    ]);
    const ready = takeNextPending(pending, "a", null);
    assert.equal(ready.item?.text, "first");
  });

  it("shifts the open edit when a queued message above it is removed", () => {
    assert.equal(pendingIndexAfterRemove(1, 1), null);
    assert.equal(pendingIndexAfterRemove(2, 0), 1);
    assert.equal(pendingIndexAfterRemove(1, 2), 1);
    assert.equal(pendingIndexAfterRemove(null, 0), null);
  });

  it("clears every pending message for a deleted chat", () => {
    let pending = enqueuePending({}, "a", "one");
    pending = enqueuePending(pending, "a", "two");
    pending = enqueuePending(pending, "b", "keep");
    pending = clearPendingForChat(pending, "a");
    assert.equal(Object.hasOwn(pending, "a"), false);
    assert.deepEqual(pendingForChat(pending, "b"), [{ text: "keep" }]);
  });
});
