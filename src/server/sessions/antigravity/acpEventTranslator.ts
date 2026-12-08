import type { SessionUiEvent } from "../../../shared/apiTypes.js";

/** Token usage reported by the agent for the latest turn or step. */
export interface AcpUsageTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

/** `ask_question` lifecycle signal extracted from tool-call updates. */
export type AcpAskSignal =
  | { phase: "opened"; toolCallId: string; questions: unknown[] }
  | { phase: "closed"; toolCallId: string };

/** What one `session/update` produced: wire events plus optional side-channel facts. */
export interface AcpUpdateTranslation {
  events: SessionUiEvent[];
  /** Latest usage after this update, when the update carried usage. */
  usage?: AcpUsageTokens;
  ask?: AcpAskSignal;
}

const ASK_QUESTION_TOOL = "ask_question";

/**
 * Accumulates one `session/load` history replay into ordered user/assistant
 * messages, including tool-call blocks. `session/load` delivers the history
 * as `session/update` notifications; the trailing meta updates
 * (`available_commands_update`, `usage_update`, `session_info_update`) mark
 * its end. Like the translator, this class keeps no I/O and no timers.
 */
export class AcpHistoryReplay {
  private readonly messages: Record<string, unknown>[] = [];
  private userParts: string[] = [];
  private blocks: Record<string, unknown>[] = [];
  private readonly toolBlocks = new Map<string, Record<string, unknown>>();
  private replayEnded = false;

  /** Whether a meta-update has ended the replay. */
  get ended(): boolean {
    return this.replayEnded;
  }

  /** Feed one replay update; returns true when a meta-update marks the replay end. */
  handle(update: unknown): boolean {
    if (!isRecord(update)) return false;
    const kind = typeof update["sessionUpdate"] === "string" ? update["sessionUpdate"] : "";
    switch (kind) {
      case "user_message_chunk": {
        this.flushAssistant();
        const text = extractChunkText(update["content"]);
        if (text !== "") this.userParts.push(text);
        return false;
      }
      case "agent_message_chunk": {
        this.flushUser();
        this.appendTextBlock("text", extractChunkText(update["content"]));
        return false;
      }
      case "agent_thought_chunk": {
        this.flushUser();
        this.appendTextBlock("thinking", extractChunkText(update["content"]));
        return false;
      }
      case "tool_call": {
        this.flushUser();
        this.trackToolCall(update);
        return false;
      }
      case "tool_call_update": {
        this.applyToolCallUpdate(update);
        return false;
      }
      case "available_commands_update":
      case "usage_update":
      case "session_info_update": {
        this.replayEnded = true;
        return true;
      }
      default:
        return false;
    }
  }

  /** Messages accumulated so far; flushes the open message into the list. */
  finish(): Record<string, unknown>[] {
    this.flushUser();
    this.flushAssistant();
    return [...this.messages];
  }

  private flushUser(): void {
    if (this.userParts.length === 0) return;
    const text = this.userParts.join("");
    this.userParts = [];
    this.messages.push({ role: "user", content: [{ type: "text", text }] });
  }

  private flushAssistant(): void {
    if (this.blocks.length === 0) return;
    this.messages.push({ role: "assistant", content: [...this.blocks] });
    this.blocks = [];
    this.toolBlocks.clear();
  }

  /**
   * Append replay text as its own block. The agent delivers replay chunks as
   * whole messages, not token deltas (verified against `agy acp`
   * `session/load`), so merging consecutive chunks would glue two separate
   * replies together without any separator. Each chunk stays a distinct
   * paragraph inside the turn's assistant message.
   */
  private appendTextBlock(channel: "text" | "thinking", text: string): void {
    if (text === "") return;
    this.blocks.push(channel === "text" ? { type: "text", text } : { type: "thinking", thinking: text });
  }

  private trackToolCall(update: Record<string, unknown>): void {
    const toolCallId = typeof update["toolCallId"] === "string" ? update["toolCallId"] : undefined;
    if (toolCallId === undefined) return;
    const toolName = typeof update["name"] === "string" ? update["name"] : "tool";
    const title = typeof update["title"] === "string" ? update["title"] : undefined;
    const args = isRecord(update["args"]) || Array.isArray(update["args"]) ? update["args"] : update["rawInput"];
    const block: Record<string, unknown> = {
      type: "tool_call",
      toolCallId,
      toolName,
      status: typeof update["status"] === "string" ? update["status"] : "pending",
      ...(title === undefined ? {} : { title }),
      ...(args === undefined ? {} : { args }),
    };
    this.blocks.push(block);
    this.toolBlocks.set(toolCallId, block);
  }

  private applyToolCallUpdate(update: Record<string, unknown>): void {
    const toolCallId = typeof update["toolCallId"] === "string" ? update["toolCallId"] : undefined;
    if (toolCallId === undefined) return;
    const block = this.toolBlocks.get(toolCallId);
    if (block === undefined) return;
    const status = typeof update["status"] === "string" ? update["status"] : undefined;
    if (status !== undefined) block["status"] = status;
    const { text, content, details } = extractToolOutput(update);
    if (text !== "") block["text"] = text;
    if (content !== undefined) block["content"] = content;
    if (details !== undefined) block["details"] = details;
  }
}

/**
 * Pure translation from ACP `session/update` payloads to PI WEB
 * `SessionUiEvent` bodies, plus accumulation of the in-flight assistant
 * stream for `streamSnapshot` and the final `message.end` payload.
 *
 * The translator keeps no I/O and no timers; the service decides what to do
 * with the events it receives.
 */
export class AcpEventTranslator {
  private readonly textParts: string[] = [];
  private readonly thinkingParts: string[] = [];
  private readonly toolNames = new Map<string, string>();
  private readonly endedToolCallIds = new Set<string>();
  private usage: AcpUsageTokens | undefined;

  /** Translate one `session/update` payload; unknown update kinds are ignored. */
  handleUpdate(update: unknown): AcpUpdateTranslation {
    if (!isRecord(update)) return { events: [] };
    const kind = typeof update["sessionUpdate"] === "string" ? update["sessionUpdate"] : "";
    switch (kind) {
      case "user_message_chunk":
        // Live turns never replay user chunks; the service appends user messages itself.
        return { events: [] };
      case "agent_message_chunk":
        return this.handleMessageChunk(update, "text");
      case "agent_thought_chunk":
        return this.handleMessageChunk(update, "thinking");
      case "tool_call":
        return this.handleToolCall(update);
      case "tool_call_update":
        return this.handleToolCallUpdate(update);
      case "usage_update": {
        const usage = extractUsage(update);
        if (usage === undefined) return { events: [] };
        this.usage = usage;
        return { events: [], usage };
      }
      default:
        return { events: [] };
    }
  }

  /** In-flight assistant message for `streamSnapshot`, or `null` when nothing has streamed yet. */
  snapshot(): unknown {
    const parts = assistantParts(this.thinkingParts, this.textParts);
    if (parts.length === 0) return null;
    return { role: "assistant", content: parts };
  }

  /** Final assistant message for `message.end`; resets the stream accumulation. */
  finalize(stopReason?: string): unknown {
    const parts = assistantParts(this.thinkingParts, this.textParts);
    this.textParts.length = 0;
    this.thinkingParts.length = 0;
    this.toolNames.clear();
    this.endedToolCallIds.clear();
    if (parts.length === 0) return undefined;
    return { role: "assistant", content: parts, ...(stopReason === undefined ? {} : { stopReason }) };
  }

  /** Latest usage seen, if any. */
  getUsage(): AcpUsageTokens | undefined {
    return this.usage;
  }

  /** Forget stream accumulation (usage survives); used when a turn is abandoned. */
  reset(): void {
    this.textParts.length = 0;
    this.thinkingParts.length = 0;
    this.toolNames.clear();
    this.endedToolCallIds.clear();
  }

  private handleMessageChunk(update: Record<string, unknown>, channel: "text" | "thinking"): AcpUpdateTranslation {
    const text = extractChunkText(update["content"]);
    if (text === "") return { events: [] };
    if (channel === "text") {
      this.textParts.push(text);
      return { events: [{ type: "assistant.delta", text }] };
    }
    this.thinkingParts.push(text);
    return { events: [{ type: "assistant.thinking.delta", text }] };
  }

  private handleToolCall(update: Record<string, unknown>): AcpUpdateTranslation {
    const toolCallId = typeof update["toolCallId"] === "string" ? update["toolCallId"] : undefined;
    if (toolCallId === undefined) return { events: [] };
    const toolName = typeof update["name"] === "string" ? update["name"] : "tool";
    const args = isRecord(update["args"]) || Array.isArray(update["args"]) ? update["args"] : update["rawInput"];
    const title = typeof update["title"] === "string" ? update["title"] : undefined;
    this.toolNames.set(toolCallId, toolName);
    this.endedToolCallIds.delete(toolCallId);
    const events: SessionUiEvent[] = [{
      type: "tool.start",
      toolName,
      toolCallId,
      summary: title ?? summarizeToolArgs(args) ?? toolName,
      ...(args === undefined ? {} : { args }),
    }];
    const ask: AcpAskSignal | undefined = toolName === ASK_QUESTION_TOOL && update["status"] === "pending"
      ? { phase: "opened", toolCallId, questions: extractQuestions(args) }
      : undefined;
    return { events, ...(ask === undefined ? {} : { ask }) };
  }

  private handleToolCallUpdate(update: Record<string, unknown>): AcpUpdateTranslation {
    const toolCallId = typeof update["toolCallId"] === "string" ? update["toolCallId"] : undefined;
    if (toolCallId === undefined) return { events: [] };
    const toolName = this.toolNames.get(toolCallId) ?? (typeof update["name"] === "string" ? update["name"] : "tool");
    const status = typeof update["status"] === "string" ? update["status"] : "";
    const { text, content, details } = extractToolOutput(update);
    const events: SessionUiEvent[] = [];
    let ask: AcpAskSignal | undefined;

    if (status === "completed" || status === "failed") {
      if (this.endedToolCallIds.has(toolCallId)) return { events };
      this.endedToolCallIds.add(toolCallId);
      events.push({
        type: "tool.end",
        toolName,
        toolCallId,
        text,
        isError: status === "failed",
        ...(content === undefined ? {} : { content }),
        ...(details === undefined ? {} : { details }),
      });
      if (toolName === ASK_QUESTION_TOOL) ask = { phase: "closed", toolCallId };
      return { events, ...(ask === undefined ? {} : { ask }) };
    }

    if (text === "" && content === undefined && details === undefined) return { events };
    events.push({
      type: "tool.update",
      toolName,
      toolCallId,
      text,
      ...(content === undefined ? {} : { content }),
      ...(details === undefined ? {} : { details }),
    });
    return { events };
  }
}

function assistantParts(thinkingParts: string[], textParts: string[]): Record<string, unknown>[] {
  const parts: Record<string, unknown>[] = [];
  const thinking = thinkingParts.join("");
  const text = textParts.join("");
  if (thinking !== "") parts.push({ type: "thinking", thinking });
  if (text !== "") parts.push({ type: "text", text });
  return parts;
}

/** ACP chunk content is `{ type: "text", text }`, sometimes wrapped as `{ type: "content", content: {...} }`. */
function extractChunkText(content: unknown): string {
  if (!isRecord(content)) return "";
  if (typeof content["text"] === "string") return content["text"];
  const inner = content["content"];
  if (isRecord(inner) && typeof inner["text"] === "string") return inner["text"];
  return "";
}

/**
 * Tool output mapping: joined text for the wire `text` field, a
 * PI-WEB-shaped `content` block list, and `details` when diff blocks or raw
 * output are present so diff previews survive the trip.
 */
function extractToolOutput(update: Record<string, unknown>): { text: string; content?: unknown; details?: unknown } {
  const blocks = Array.isArray(update["content"]) ? update["content"] : [];
  const textParts: string[] = [];
  const contentParts: Record<string, unknown>[] = [];
  const diffs: Record<string, unknown>[] = [];
  for (const block of blocks) {
    if (!isRecord(block)) continue;
    const type = typeof block["type"] === "string" ? block["type"] : "";
    if (type === "diff") {
      const diff: Record<string, unknown> = {};
      if (typeof block["path"] === "string") diff["path"] = block["path"];
      if (typeof block["oldText"] === "string") diff["oldText"] = block["oldText"];
      if (typeof block["newText"] === "string") diff["newText"] = block["newText"];
      diffs.push(diff);
      textParts.push(`diff for ${typeof block["path"] === "string" ? block["path"] : "file"}`);
      continue;
    }
    const inner = isRecord(block["content"]) ? block["content"] : block;
    const text = typeof inner["text"] === "string" ? inner["text"] : undefined;
    if (text !== undefined) {
      textParts.push(text);
      contentParts.push({ type: "text", text });
    }
  }
  const rawOutput = typeof update["rawOutput"] === "string" ? update["rawOutput"] : undefined;
  if (textParts.length === 0 && rawOutput !== undefined) textParts.push(rawOutput);
  const details: Record<string, unknown> = {};
  if (diffs.length > 0) details["diffs"] = diffs;
  if (rawOutput !== undefined && textParts.join("") === rawOutput) details["rawOutput"] = rawOutput;
  return {
    text: textParts.join(""),
    ...(contentParts.length > 0 ? { content: contentParts } : {}),
    ...(Object.keys(details).length > 0 ? { details } : {}),
  };
}

/** `usage_update` shapes seen or plausible: nested `usage`, camelCase, or snake_case token fields. */
function extractUsage(update: Record<string, unknown>): AcpUsageTokens | undefined {
  const candidates: unknown[] = [update["usage"], update];
  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;
    const input = firstNumber(candidate, ["inputTokens", "input_tokens", "input"]);
    const output = firstNumber(candidate, ["outputTokens", "output_tokens", "output"]);
    if (input === undefined && output === undefined) continue;
    const cacheRead = firstNumber(candidate, ["cacheReadTokens", "cache_read_tokens", "cacheRead", "cache_read"]) ?? 0;
    const cacheWrite = firstNumber(candidate, ["cacheWriteTokens", "cache_write_tokens", "cacheWrite", "cache_write"]) ?? 0;
    const total = firstNumber(candidate, ["totalTokens", "total_tokens", "total"]) ?? (input ?? 0) + (output ?? 0);
    return { input: input ?? 0, output: output ?? 0, cacheRead, cacheWrite, total };
  }
  return undefined;
}

function firstNumber(record: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

/** `ask_question` carries its questions in `args.questions` (or `rawInput.questions`). */
function extractQuestions(args: unknown): unknown[] {
  if (!isRecord(args)) return [];
  const questions = args["questions"];
  return Array.isArray(questions) ? questions : [];
}

function summarizeToolArgs(args: unknown): string | undefined {
  if (!isRecord(args)) return undefined;
  const command = args["command"] ?? args["CommandLine"];
  if (typeof command === "string" && command !== "") return command;
  const path = args["path"] ?? args["Path"] ?? args["file_path"];
  if (typeof path === "string" && path !== "") return path;
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}