import type { AssistantMessage, AssistantMessageEvent, StopReason, Usage } from "@earendil-works/pi-ai";
import type { OpenAIErrorEnvelope } from "./errors.ts";

export interface CompletionContext {
  id: string;
  created: number;
  /** The Assistant name — this is what OpenAI's `model` field reports back (ADR-0002). */
  assistantName: string;
}

type OpenAIFinishReason = "stop" | "length" | "tool_calls";

/** `deferred` and terminal failure reasons have no OpenAI equivalent; both surface as "stop". */
export function mapFinishReason(stopReason: StopReason): OpenAIFinishReason {
  switch (stopReason) {
    case "length":
      return "length";
    case "toolUse":
      return "tool_calls";
    default:
      return "stop";
  }
}

export const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** Sums Usage across however many LLM calls a Run made — one at this milestone, but the seam exists from the start. */
export function sumUsage(usages: readonly Usage[]): Usage {
  return usages.reduce<Usage>(
    (total, usage) => ({
      input: total.input + usage.input,
      output: total.output + usage.output,
      cacheRead: total.cacheRead + usage.cacheRead,
      cacheWrite: total.cacheWrite + usage.cacheWrite,
      totalTokens: total.totalTokens + usage.totalTokens,
      cost: {
        input: total.cost.input + usage.cost.input,
        output: total.cost.output + usage.cost.output,
        cacheRead: total.cost.cacheRead + usage.cost.cacheRead,
        cacheWrite: total.cost.cacheWrite + usage.cost.cacheWrite,
        total: total.cost.total + usage.cost.total,
      },
    }),
    ZERO_USAGE,
  );
}

function toOpenAIUsage(usage: Usage) {
  return { prompt_tokens: usage.input, completion_tokens: usage.output, total_tokens: usage.totalTokens };
}

/**
 * Runtime bookkeeping for a server-executed Tool call — the Activity channel (CONTEXT.md).
 * Carried on `delta.pi_activity`, namespaced and never mixed into `delta.content`: hidden tool
 * traffic is observable but is not assistant output.
 */
interface ToolActivityBase {
  toolCallId: string;
  toolName: string;
}

export type ToolActivity =
  | (ToolActivityBase & { type: "tool_start"; args: unknown })
  | (ToolActivityBase & { type: "tool_update"; partialResult: unknown })
  | (ToolActivityBase & { type: "tool_end"; result: unknown; isError: boolean });

/**
 * Runtime bookkeeping for a mid-Run context compaction (CONTEXT.md: Context strategy,
 * Activity) — only ever emitted for an Assistant whose `contextStrategy` is `"compact"`.
 * `tokensBefore` is the estimate that tripped the compaction threshold on `compaction_start`,
 * and pi's own pre-compaction estimate (usually the same figure) on `compaction_end`.
 */
export type CompactionActivity =
  | { type: "compaction_start"; tokensBefore: number }
  | { type: "compaction_end"; tokensBefore: number; usage?: Usage };

export type Activity = ToolActivity | CompactionActivity;

export interface ChatCompletionChunk {
  id: string;
  object: "chat.completion.chunk";
  created: number;
  model: string;
  choices: [
    {
      index: 0;
      delta: { role?: "assistant"; content?: string; reasoning_content?: string; pi_activity?: Activity };
      finish_reason: OpenAIFinishReason | null;
    },
  ];
}

export type SseEvent = { type: "chunk"; chunk: ChatCompletionChunk } | { type: "error"; envelope: OpenAIErrorEnvelope };

function chunk(ctx: CompletionContext, delta: ChatCompletionChunk["choices"][0]["delta"], finishReason: OpenAIFinishReason | null = null): SseEvent {
  return {
    type: "chunk",
    chunk: {
      id: ctx.id,
      object: "chat.completion.chunk",
      created: ctx.created,
      model: ctx.assistantName,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    },
  };
}

/** Wraps one Activity update (tool or compaction) as an SSE chunk carrying only `pi_activity`. */
export function activityChunk(ctx: CompletionContext, activity: Activity): SseEvent {
  return chunk(ctx, { pi_activity: activity });
}

/**
 * Maps one pi-ai AssistantMessageEvent to an OpenAI SSE payload, or `null` for events with no
 * OpenAI wire equivalent (structural start/end markers; tool-call deltas, which the Activity
 * channel carries instead — see `activityChunk`). This is where wire-compatibility risk
 * concentrates — see ADR referenced by issue #1: role only appears on the first chunk, and
 * `finish_reason` must land on the final one.
 */
export function toChatCompletionChunk(event: AssistantMessageEvent, ctx: CompletionContext): SseEvent | null {
  switch (event.type) {
    case "start":
      return chunk(ctx, { role: "assistant" });
    case "text_delta":
      return chunk(ctx, { content: event.delta });
    case "thinking_delta":
      return chunk(ctx, { reasoning_content: event.delta });
    case "done":
      return chunk(ctx, {}, mapFinishReason(event.reason));
    case "error":
      return {
        type: "error",
        envelope: {
          error: {
            message: event.error.errorMessage ?? "The upstream model provider failed",
            type: "api_error",
            code: null,
          },
        },
      };
    default:
      return null;
  }
}

function contentText(message: AssistantMessage): string {
  return message.content
    .filter((block): block is Extract<typeof block, { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join("");
}

function reasoningText(message: AssistantMessage): string | undefined {
  const blocks = message.content.filter((block): block is Extract<typeof block, { type: "thinking" }> => block.type === "thinking");
  return blocks.length > 0 ? blocks.map((block) => block.thinking).join("") : undefined;
}

export interface ChatCompletion {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  choices: [
    {
      index: 0;
      message: { role: "assistant"; content: string; reasoning_content?: string };
      finish_reason: OpenAIFinishReason;
    },
  ];
  usage: ReturnType<typeof toOpenAIUsage>;
  /** Namespaced breakdown alongside the OpenAI-shaped `usage` — never mixed into it. */
  pi_usage: Usage;
}

/** Builds the non-streaming (`stream: false`) response body for a completed Run. */
export function toChatCompletion(message: AssistantMessage, ctx: CompletionContext, usage: Usage = message.usage): ChatCompletion {
  const reasoning = reasoningText(message);
  return {
    id: ctx.id,
    object: "chat.completion",
    created: ctx.created,
    model: ctx.assistantName,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: contentText(message), ...(reasoning !== undefined ? { reasoning_content: reasoning } : {}) },
        finish_reason: mapFinishReason(message.stopReason),
      },
    ],
    usage: toOpenAIUsage(usage),
    pi_usage: usage,
  };
}

export function formatSseLine(data: unknown): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

export function formatSseDone(): string {
  return "data: [DONE]\n\n";
}
