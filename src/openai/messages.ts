import type { Message, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { ZERO_USAGE } from "./completions.ts";

/** Thrown when a caller's request body cannot be honoured under this milestone's contract. */
export class InvalidRequestError extends Error {
  override readonly name = "InvalidRequestError";
}

/** Placeholder Model reference for a caller-supplied historical assistant turn: it wasn't
 * produced by a Run this server drove, so the real provider/model/api that generated it is
 * unknown and irrelevant — only `content` matters when the turn is replayed as context. */
const REPLAYED_TURN_MODEL_ID = "unknown";

export interface OpenAITextPart {
  type: "text";
  text: string;
}

export type OpenAIContentPart = OpenAITextPart | { type: string; [key: string]: unknown };

export interface OpenAIChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | OpenAIContentPart[] | null;
  /** Required on a `role: "tool"` message: the id the server issued with the pending call. */
  tool_call_id?: string;
  /**
   * Marks a `role: "tool"` message as a failed or declined client-side execution — a dismissed
   * `ask_question`, a permission the user refused, a device read that threw. Maps straight onto
   * `ToolResultMessage.isError`, so the model sees a normal error tool result and can re-ask or
   * proceed without it. Namespaced per ADR-0005: OpenAI has no field for this.
   */
  x_is_error?: boolean;
}

function resolveContentText(content: OpenAIChatMessage["content"]): string {
  if (typeof content === "string") {
    return content;
  }
  if (content === null || content === undefined) {
    throw new InvalidRequestError("Message content must not be null");
  }
  return content
    .map((part) => {
      if (part.type !== "text" || typeof (part as OpenAITextPart).text !== "string") {
        throw new InvalidRequestError(`Unsupported message content part type "${part.type}" — this milestone accepts text only`);
      }
      return (part as OpenAITextPart).text;
    })
    .join("\n");
}

/**
 * Converts a caller's OpenAI `messages` array into pi Messages. Ephemeral requests (no
 * `conversation_id`) honour this array verbatim; persisted Conversations convert only the
 * trailing user turn and ignore the rest (ADR-0003: the Transcript is authoritative).
 *
 * System messages are dropped: Policy always owns the system prompt, never the caller.
 */
export function toAgentMessages(messages: readonly OpenAIChatMessage[]): Message[] {
  const timestamp = Date.now();
  const result: Message[] = [];

  for (const message of messages) {
    if (message.role === "system") {
      continue;
    }
    if (message.role === "tool") {
      // Handled out of band by `toToolResultMessages`, which needs the Conversation's pending
      // calls to resolve the result's `toolName` and to reject an id the server never issued.
      // Reaching here means the message was not part of the request's trailing tool run.
      throw new InvalidRequestError(
        'A "tool" message is only accepted as the trailing messages of a request with a "conversation_id" whose Conversation has a pending client-executed Tool call',
      );
    }
    const text = resolveContentText(message.content);
    if (message.role === "user") {
      result.push({ role: "user", content: text, timestamp });
    } else {
      result.push({
        role: "assistant",
        content: [{ type: "text", text }],
        api: "openai-completions",
        provider: "openai",
        model: REPLAYED_TURN_MODEL_ID,
        usage: ZERO_USAGE,
        stopReason: "stop",
        timestamp,
      });
    }
  }

  return result;
}

/** The contiguous run of `role: "tool"` messages at the end of a caller's `messages` array —
 * the client's half of a client-executed Tool round-trip (ADR-0006). Everything before it is
 * the caller replaying its own history, which a persisted Conversation ignores (ADR-0003). */
export function trailingToolMessages(messages: readonly OpenAIChatMessage[]): OpenAIChatMessage[] {
  let start = messages.length;
  while (start > 0 && messages[start - 1]!.role === "tool") start--;
  return messages.slice(start);
}

/**
 * Converts the client's answers to pending client-executed Tool calls into real
 * `ToolResultMessage`s (ADR-0006). `pending` comes from the stored Transcript, and is what makes
 * this safe: a caller can only answer a call the server itself issued, which is the actual guard
 * against a forged tool result — not the request's `tools` field, which this server never reads.
 *
 * The result's `toolName` is taken from the pending call rather than the request, because
 * OpenAI's `role: "tool"` message carries only `tool_call_id` and `content`.
 *
 * Every pending call must be answered in the same request: the Run resumes from the whole tool
 * batch, so a partial set would leave the Transcript with an unmatched call and no Run to close
 * it. A caller that wants out sends a normal user turn instead, which writes synthetic abandoned
 * results (`toAbandonedToolResults`).
 */
export function toToolResultMessages(toolMessages: readonly OpenAIChatMessage[], pending: readonly ToolCall[]): ToolResultMessage[] {
  const pendingById = new Map(pending.map((call) => [call.id, call]));
  const timestamp = Date.now();
  const answered = new Set<string>();
  const results: ToolResultMessage[] = [];

  for (const message of toolMessages) {
    const toolCallId = message.tool_call_id;
    if (typeof toolCallId !== "string" || toolCallId.length === 0) {
      throw new InvalidRequestError('A "tool" message requires a non-empty "tool_call_id"');
    }
    const call = pendingById.get(toolCallId);
    if (!call) {
      throw new InvalidRequestError(`No pending client-executed Tool call "${toolCallId}" for this Conversation`);
    }
    if (answered.has(toolCallId)) {
      throw new InvalidRequestError(`Duplicate result for Tool call "${toolCallId}"`);
    }
    if (message.x_is_error !== undefined && typeof message.x_is_error !== "boolean") {
      throw new InvalidRequestError('"x_is_error" must be a boolean');
    }
    // Deliberately not coerced to "": `content` is the whole model-visible payload of the
    // round-trip, and a null one means the client has nothing to report — including for a
    // dismissal, which the convention expects to carry text plus `x_is_error`. Saying so beats
    // resuming the Run with an empty answer the model cannot act on.
    if (message.content === null || message.content === undefined) {
      throw new InvalidRequestError(`A "tool" message requires "content" — the text the model sees as the result of call "${toolCallId}"`);
    }
    answered.add(toolCallId);
    results.push({
      role: "toolResult",
      toolCallId,
      toolName: call.name,
      content: [{ type: "text", text: resolveContentText(message.content) }],
      isError: message.x_is_error === true,
      timestamp,
    });
  }

  const unanswered = pending.filter((call) => !answered.has(call.id));
  if (unanswered.length > 0) {
    throw new InvalidRequestError(`Missing results for pending client-executed Tool call(s): ${unanswered.map((call) => call.id).join(", ")}`);
  }
  return results;
}
