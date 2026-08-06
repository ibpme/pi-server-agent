import { describe, expect, test } from "bun:test";
import type { AssistantMessage, AssistantMessageEvent, Usage } from "@earendil-works/pi-ai";
import {
  formatSseDone,
  formatSseLine,
  mapFinishReason,
  sumUsage,
  toChatCompletion,
  toChatCompletionChunk,
} from "../src/openai/completions.ts";

const ctx = { id: "chatcmpl-test", created: 1_700_000_000, assistantName: "research-assistant" };

const zeroUsage: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function partial(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-x",
    usage: zeroUsage,
    stopReason: "pending",
    timestamp: 0,
    ...overrides,
  };
}

describe("mapFinishReason", () => {
  test.each([
    ["stop", "stop"],
    ["length", "length"],
    ["toolUse", "tool_calls"],
    ["deferred", "stop"],
    ["error", "stop"],
    ["aborted", "stop"],
  ] as const)("maps %s to %s", (stopReason, expected) => {
    expect(mapFinishReason(stopReason)).toBe(expected);
  });
});

describe("toChatCompletionChunk", () => {
  test("start emits the role-only first chunk", () => {
    const event: AssistantMessageEvent = { type: "start", partial: partial() };
    const sse = toChatCompletionChunk(event, ctx);
    expect(sse?.type).toBe("chunk");
    if (sse?.type !== "chunk") throw new Error("expected chunk");
    expect(sse.chunk.choices[0]?.delta).toEqual({ role: "assistant" });
    expect(sse.chunk.object).toBe("chat.completion.chunk");
    expect(sse.chunk.model).toBe("research-assistant");
  });

  test("text_delta maps to delta.content", () => {
    const event: AssistantMessageEvent = { type: "text_delta", contentIndex: 0, delta: "hi", partial: partial() };
    const sse = toChatCompletionChunk(event, ctx);
    if (sse?.type !== "chunk") throw new Error("expected chunk");
    expect(sse.chunk.choices[0]?.delta).toEqual({ content: "hi" });
  });

  test("thinking_delta maps to delta.reasoning_content", () => {
    const event: AssistantMessageEvent = { type: "thinking_delta", contentIndex: 0, delta: "pondering", partial: partial() };
    const sse = toChatCompletionChunk(event, ctx);
    if (sse?.type !== "chunk") throw new Error("expected chunk");
    expect(sse.chunk.choices[0]?.delta).toEqual({ reasoning_content: "pondering" });
  });

  test("structural markers produce no chunk", () => {
    for (const type of ["text_start", "text_end", "thinking_start", "thinking_end", "toolcall_start", "toolcall_delta"] as const) {
      const event = { type, contentIndex: 0, delta: "", content: "", partial: partial() } as unknown as AssistantMessageEvent;
      expect(toChatCompletionChunk(event, ctx)).toBeNull();
    }
  });

  test("done emits a finish_reason chunk with no content delta", () => {
    const message = partial({ stopReason: "stop" });
    const event: AssistantMessageEvent = { type: "done", reason: "stop", message };
    const sse = toChatCompletionChunk(event, ctx);
    if (sse?.type !== "chunk") throw new Error("expected chunk");
    expect(sse.chunk.choices[0]?.delta).toEqual({});
    expect(sse.chunk.choices[0]?.finish_reason).toBe("stop");
  });

  test("error produces an error envelope, not a chunk", () => {
    const message = partial({ stopReason: "error", errorMessage: "upstream exploded" });
    const event: AssistantMessageEvent = { type: "error", reason: "error", error: message };
    const sse = toChatCompletionChunk(event, ctx);
    expect(sse?.type).toBe("error");
    if (sse?.type !== "error") throw new Error("expected error");
    expect(sse.envelope.error.message).toContain("upstream exploded");
  });
});

describe("sumUsage", () => {
  test("sums fields across multiple usage objects", () => {
    const a: Usage = { input: 10, output: 5, cacheRead: 1, cacheWrite: 2, totalTokens: 15, cost: { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0.02, total: 0.33 } };
    const b: Usage = { input: 3, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 7, cost: { input: 0.03, output: 0.04, cacheRead: 0, cacheWrite: 0, total: 0.07 } };
    const total = sumUsage([a, b]);
    expect(total.input).toBe(13);
    expect(total.output).toBe(9);
    expect(total.cacheRead).toBe(1);
    expect(total.cacheWrite).toBe(2);
    expect(total.totalTokens).toBe(22);
    expect(total.cost.input).toBeCloseTo(0.13);
    expect(total.cost.output).toBeCloseTo(0.24);
    expect(total.cost.cacheRead).toBeCloseTo(0.01);
    expect(total.cost.cacheWrite).toBeCloseTo(0.02);
    expect(total.cost.total).toBeCloseTo(0.4);
  });

  test("returns zero usage for an empty list", () => {
    expect(sumUsage([])).toEqual(zeroUsage);
  });
});

describe("toChatCompletion", () => {
  test("builds a non-streaming completion with OpenAI usage plus namespaced pi_usage", () => {
    const message = partial({
      content: [{ type: "text", text: "hello there" }],
      stopReason: "stop",
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 } },
    });
    const completion = toChatCompletion(message, ctx);
    expect(completion.object).toBe("chat.completion");
    expect(completion.model).toBe("research-assistant");
    expect(completion.choices[0]?.message).toEqual({ role: "assistant", content: "hello there" });
    expect(completion.choices[0]?.finish_reason).toBe("stop");
    expect(completion.usage).toEqual({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
    expect(completion.pi_usage.totalTokens).toBe(15);
  });

  test("includes reasoning_content when the message has thinking blocks", () => {
    const message = partial({
      content: [
        { type: "thinking", thinking: "let me think" },
        { type: "text", text: "answer" },
      ],
      stopReason: "stop",
    });
    const completion = toChatCompletion(message, ctx);
    expect(completion.choices[0]?.message).toMatchObject({ content: "answer", reasoning_content: "let me think" });
  });
});

describe("SSE framing", () => {
  test("formatSseLine wraps JSON in the data: prefix and blank line", () => {
    expect(formatSseLine({ a: 1 })).toBe(`data: ${JSON.stringify({ a: 1 })}\n\n`);
  });

  test("formatSseDone emits the [DONE] sentinel", () => {
    expect(formatSseDone()).toBe("data: [DONE]\n\n");
  });
});
