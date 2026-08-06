import type { Message } from "@earendil-works/pi-ai";

/** Thrown when a caller's request body cannot be honoured under this milestone's contract. */
export class InvalidRequestError extends Error {
  override readonly name = "InvalidRequestError";
}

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
 * Converts a caller's OpenAI `messages` array into pi Messages. Ephemeral requests honour
 * this array verbatim (ADR: the Transcript is server-owned and only applies to persisted
 * Conversations, not to this milestone's ephemeral-only requests).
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
        model: "unknown",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp,
      });
    }
  }

  return result;
}
