import { describe, expect, it } from "vitest";
import { AcpEventTranslator, AcpHistoryReplay } from "./acpEventTranslator.js";

describe("AcpEventTranslator message chunks", () => {
  it("translates agent_message_chunk into assistant.delta and accumulates the stream", () => {
    const translator = new AcpEventTranslator();

    const first = translator.handleUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hel" } });
    const second = translator.handleUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "content", content: { type: "text", text: "lo" } } });

    expect(first.events).toEqual([{ type: "assistant.delta", text: "Hel" }]);
    expect(second.events).toEqual([{ type: "assistant.delta", text: "lo" }]);
    expect(translator.snapshot()).toEqual({ role: "assistant", content: [{ type: "text", text: "Hello" }] });
  });

  it("translates agent_thought_chunk into assistant.thinking.delta", () => {
    const translator = new AcpEventTranslator();

    const translation = translator.handleUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hmm" } });

    expect(translation.events).toEqual([{ type: "assistant.thinking.delta", text: "hmm" }]);
    expect(translator.snapshot()).toEqual({ role: "assistant", content: [{ type: "thinking", thinking: "hmm" }] });
  });

  it("finalizes into one assistant message with thinking before text and resets accumulation", () => {
    const translator = new AcpEventTranslator();
    translator.handleUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "plan" } });
    translator.handleUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } });

    const message = translator.finalize("end_turn");

    expect(message).toEqual({
      role: "assistant",
      content: [{ type: "thinking", thinking: "plan" }, { type: "text", text: "answer" }],
      stopReason: "end_turn",
    });
    expect(translator.snapshot()).toBeNull();
    expect(translator.finalize()).toBeUndefined();
  });

  it("ignores empty chunks and unknown update kinds", () => {
    const translator = new AcpEventTranslator();

    expect(translator.handleUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } }).events).toEqual([]);
    expect(translator.handleUpdate({ sessionUpdate: "plan", entries: [] }).events).toEqual([]);
    expect(translator.handleUpdate("not-an-object").events).toEqual([]);
    expect(translator.snapshot()).toBeNull();
  });
});

describe("AcpEventTranslator tool calls", () => {
  it("maps tool_call to tool.start with title summary and args", () => {
    const translator = new AcpEventTranslator();

    const translation = translator.handleUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "call-1",
      name: "run_command",
      args: { CommandLine: "ls -la" },
      status: "pending",
      kind: "execute",
      title: "ls -la",
    });

    expect(translation.events).toEqual([{
      type: "tool.start",
      toolName: "run_command",
      toolCallId: "call-1",
      summary: "ls -la",
      args: { CommandLine: "ls -la" },
    }]);
  });

  it("maps in_progress to tool.update and completed to tool.end with content", () => {
    const translator = new AcpEventTranslator();
    translator.handleUpdate({ sessionUpdate: "tool_call", toolCallId: "call-1", name: "view_file", status: "pending" });

    const update = translator.handleUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      status: "in_progress",
      content: [{ type: "content", content: { type: "text", text: "partial" } }],
    });
    const end = translator.handleUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "full output" } }],
    });

    expect(update.events).toEqual([{
      type: "tool.update",
      toolName: "view_file",
      toolCallId: "call-1",
      text: "partial",
      content: [{ type: "text", text: "partial" }],
    }]);
    expect(end.events).toEqual([{
      type: "tool.end",
      toolName: "view_file",
      toolCallId: "call-1",
      text: "full output",
      isError: false,
      content: [{ type: "text", text: "full output" }],
    }]);
    // A repeated completion must not end the tool twice.
    expect(translator.handleUpdate({ sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "completed" }).events).toEqual([]);
  });

  it("marks failed tools and carries diff content into details", () => {
    const translator = new AcpEventTranslator();
    translator.handleUpdate({ sessionUpdate: "tool_call", toolCallId: "call-2", name: "replace_file_content", status: "pending" });

    const end = translator.handleUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-2",
      status: "failed",
      content: [
        { type: "diff", path: "src/a.ts", oldText: "a", newText: "b" },
        { type: "content", content: { type: "text", text: "rejected" } },
      ],
    });

    expect(end.events).toEqual([{
      type: "tool.end",
      toolName: "replace_file_content",
      toolCallId: "call-2",
      text: "diff for src/a.tsrejected",
      isError: true,
      content: [{ type: "text", text: "rejected" }],
      details: { diffs: [{ path: "src/a.ts", oldText: "a", newText: "b" }] },
    }]);
  });

  it("detects a pending ask_question and reports it closed when completed", () => {
    const translator = new AcpEventTranslator();
    const questions = [{ question: "Which color?", options: ["Red", "Blue"], is_multi_select: false }];

    const opened = translator.handleUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "ask-1",
      name: "ask_question",
      args: { questions },
      status: "pending",
    });
    expect(opened.ask).toEqual({ phase: "opened", toolCallId: "ask-1", questions });

    const closed = translator.handleUpdate({ sessionUpdate: "tool_call_update", toolCallId: "ask-1", status: "completed" });
    expect(closed.ask).toEqual({ phase: "closed", toolCallId: "ask-1" });
  });
});

describe("AcpHistoryReplay turn separation", () => {
  it("keeps consecutive agent message chunks as separate blocks instead of gluing them", () => {
    const replay = new AcpHistoryReplay();
    replay.handle({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "frage" } });
    // The agent replays whole messages, not token deltas: two consecutive
    // chunks are two replies and must not merge into one glued block.
    replay.handle({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "erste Antwort." } });
    replay.handle({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Letzte IDLE-Watch-Meldung quittiert." } });

    const messages = replay.finish();
    expect(messages).toHaveLength(2);
    expect(messages[1]).toEqual({
      role: "assistant",
      content: [
        { type: "text", text: "erste Antwort." },
        { type: "text", text: "Letzte IDLE-Watch-Meldung quittiert." },
      ],
    });
  });

  it("still separates turns at user messages and tool calls", () => {
    const replay = new AcpHistoryReplay();
    replay.handle({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "eins" } });
    replay.handle({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "A" } });
    replay.handle({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "zwei" } });
    replay.handle({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "B" } });
    replay.handle({ sessionUpdate: "tool_call", toolCallId: "call-1", name: "run_command", status: "completed" });
    replay.handle({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "C" } });

    const messages = replay.finish();
    expect(messages.map((message) => message["role"])).toEqual(["user", "assistant", "user", "assistant"]);
    expect(messages[3]?.["content"]).toEqual([
      { type: "text", text: "B" },
      { type: "tool_call", toolCallId: "call-1", toolName: "run_command", status: "completed" },
      { type: "text", text: "C" },
    ]);
  });

  it("reports the replay end on a meta-update", () => {
    const replay = new AcpHistoryReplay();
    expect(replay.ended).toBe(false);
    expect(replay.handle({ sessionUpdate: "session_info_update", title: "t" })).toBe(true);
    expect(replay.ended).toBe(true);
  });
});

describe("AcpEventTranslator usage", () => {
  it("extracts snake_case token usage and keeps it across reset", () => {
    const translator = new AcpEventTranslator();

    const translation = translator.handleUpdate({
      sessionUpdate: "usage_update",
      usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 50, total_tokens: 170 },
    });

    expect(translation.usage).toEqual({ input: 100, output: 20, cacheRead: 50, cacheWrite: 0, total: 170 });
    expect(translator.getUsage()).toEqual(translation.usage);
  });

  it("extracts flat camelCase usage without a nested usage object", () => {
    const translator = new AcpEventTranslator();

    const translation = translator.handleUpdate({ sessionUpdate: "usage_update", inputTokens: 5, outputTokens: 7 });

    expect(translation.usage).toEqual({ input: 5, output: 7, cacheRead: 0, cacheWrite: 0, total: 12 });
  });
});