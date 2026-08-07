import type { Message } from "@earendil-works/pi-ai";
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
  tool_call_id?: string;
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
      throw new InvalidRequestError("Tool messages are not supported — zero Tools ship in this milestone");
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
