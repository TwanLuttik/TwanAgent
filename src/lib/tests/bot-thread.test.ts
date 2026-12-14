import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BOT_STATUS_PREFIX, botPaneTasks, botThreadItems, isBotChat } from "../bot-thread.ts";
import type { ChatMessage } from "../chat-types.ts";

describe("bot thread", () => {
  it("shows text and a task, and hides tool calls", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "Fix the sidebar" },
      {
        role: "assistant",
        content: "I'll start that.",
        tool_calls: [
          { id: "t1", name: "write_file", arguments: "{\"path\":\"notes.md\"}" },
          { id: "t2", name: "start_task", arguments: "{\"title\":\"Fix sidebar\",\"prompt\":\"Update the list.\"}" },
        ],
      },
      { role: "tool", tool_call_id: "t1", content: "wrote notes.md" },
      { role: "tool", tool_call_id: "t2", content: "{\"status\":\"running\"}" },
      { role: "user", content: `${BOT_STATUS_PREFIX} {"id":"t2","status":"done"}` },
    ];
    assert.deepEqual(botThreadItems(messages), [
      { kind: "text", role: "user", text: "Fix the sidebar" },
      { kind: "text", role: "assistant", text: "I'll start that." },
      { kind: "task", id: "t2", title: "Fix sidebar", status: "done", prompt: "Update the list." },
    ]);
  });

  it("shows a start failure as a reply, not a task row", () => {
    const messages: ChatMessage[] = [
      {
        role: "assistant",
        tool_calls: [{ id: "t1", name: "start_task", arguments: "{\"title\":\"Ship\"}" }],
      },
      { role: "tool", tool_call_id: "t1", content: "Couldn't create the chat" },
    ];
    assert.deepEqual(botThreadItems(messages), [
      { kind: "text", role: "assistant", text: "Couldn't create the chat" },
    ]);
  });

  it("opens the background chat and accepts a status note for that chat", () => {
    const messages: ChatMessage[] = [
      {
        role: "assistant",
        tool_calls: [{ id: "t2", name: "start_task", arguments: "{\"title\":\"Fix sidebar\",\"prompt\":\"Update the list.\"}" }],
      },
      { role: "tool", tool_call_id: "t2", content: "{\"status\":\"running\",\"conversationId\":\"chat-9\"}" },
      { role: "user", content: `${BOT_STATUS_PREFIX} {"id":"chat-9","status":"done"}` },
    ];
    assert.deepEqual(botThreadItems(messages), [
      { kind: "task", id: "t2", title: "Fix sidebar", status: "done", prompt: "Update the list.", conversationId: "chat-9" },
    ]);
  });

  it("lists a bot's tasks with live status ahead of older work", () => {
    const items = botThreadItems([
      {
        role: "assistant",
        tool_calls: [
          { id: "a", name: "start_task", arguments: "{\"title\":\"Old\"}" },
          { id: "b", name: "start_task", arguments: "{\"title\":\"Broken\"}" },
        ],
      },
      { role: "tool", tool_call_id: "a", content: "{\"conversationId\":\"old\"}" },
      { role: "tool", tool_call_id: "b", content: "{\"status\":\"failed\",\"conversationId\":\"bad\"}" },
    ]);
    assert.deepEqual(
      botPaneTasks(
        [
          { id: "old", title: "Old", updated_at: "2026-01-02T00:00:00Z", preview: "Old" },
          { id: "bad", title: "Broken", updated_at: "2026-01-03T00:00:00Z", preview: "Could not list todos" },
          { id: "live", title: "Now", updated_at: "2026-01-01T00:00:00Z" },
          { id: "ask", title: "Ask", updated_at: "2026-01-04T00:00:00Z" },
        ],
        items,
        { live: {} },
        new Set(["ask"]),
      ),
      [
        { id: "ask", title: "Ask", updatedAt: "2026-01-04T00:00:00Z", preview: "", status: "needs-you" },
        { id: "live", title: "Now", updatedAt: "2026-01-01T00:00:00Z", preview: "", status: "running" },
        { id: "bad", title: "Broken", updatedAt: "2026-01-03T00:00:00Z", preview: "Could not list todos", status: "failed" },
        { id: "old", title: "Old", updatedAt: "2026-01-02T00:00:00Z", preview: "", status: "done" },
      ],
    );
  });

  it("pins a saved running task above finished work, newest first", () => {
    assert.deepEqual(
      botPaneTasks(
        [
          { id: "old", title: "Alpha", updated_at: "", status: "done" },
          { id: "now", title: "Zebra", updated_at: "", status: "running" },
          { id: "mid", title: "Middle", updated_at: "", status: "done" },
        ],
        [],
        {},
        new Set(),
      ),
      [
        { id: "now", title: "Zebra", updatedAt: "", preview: "", status: "running" },
        { id: "mid", title: "Middle", updatedAt: "", preview: "", status: "done" },
        { id: "old", title: "Alpha", updatedAt: "", preview: "", status: "done" },
      ],
    );
  });

  it("knows a bot chat from either list", () => {
    assert.equal(isBotChat("b", [{ id: "b", kind: "bot" }], []), true);
    assert.equal(isBotChat("b", [], [{ conversations: [{ id: "b", kind: "bot" }] }]), true);
    assert.equal(isBotChat("c", [{ id: "c", kind: "chat" }], []), false);
    assert.equal(isBotChat("", [], []), false);
  });
});
