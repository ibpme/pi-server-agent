import { describe, expect, test } from "bun:test";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { completeChatCompletion, streamChatCompletion } from "../src/run.ts";
import { ContextLimitError } from "../src/openai/errors.ts";
import { addTool } from "../src/tools/add.ts";
import { DEFAULT_TOOL_CONCURRENCY, DEFAULT_TOOL_MAX_OUTPUT_BYTES, DEFAULT_TOOL_TIMEOUT_MS } from "../src/tools/safety.ts";
import type { ContextStrategy, ResolvedAssistant } from "../src/types.ts";

function setup(options: { contextStrategy: ContextStrategy; contextWindow: number; tools?: AgentTool[] }) {
  const faux = fauxProvider({ provider: "faux-test", api: "faux-test", models: [{ id: "faux-1", contextWindow: options.contextWindow }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const assistant: ResolvedAssistant = {
    name: "research-assistant",
    systemPrompt: "You are helpful.",
    model: faux.getModel(),
    thinkingLevel: "off",
    tools: options.tools ?? [],
    toolSafety: { timeoutMs: DEFAULT_TOOL_TIMEOUT_MS, maxOutputBytes: DEFAULT_TOOL_MAX_OUTPUT_BYTES, concurrency: DEFAULT_TOOL_CONCURRENCY },
    contextStrategy: options.contextStrategy,
  };
  return { faux, models, assistant };
}

async function collectChunks(stream: ReadableStream<Uint8Array>) {
  const text = await new Response(stream).text();
  return text
    .split("\n\n")
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice("data: ".length)));
}

// pi's `DEFAULT_COMPACTION_SETTINGS.reserveTokens` is 16384 — any `contextWindow` smaller than
// that makes `shouldCompact`'s threshold negative, so even a trivial reply overflows. That is
// enough to exercise "error"/"compact" deterministically without needing huge scripted content.
const TINY_CONTEXT_WINDOW = 100;

describe("Context strategy — \"error\" (default)", () => {
  test("completeChatCompletion rejects the Run with a typed error reporting tokens and limit", async () => {
    const { faux, models, assistant } = setup({ contextStrategy: "error", contextWindow: TINY_CONTEXT_WINDOW });
    faux.setResponses([fauxAssistantMessage("hello there"), fauxAssistantMessage("hello again")]);

    await expect(completeChatCompletion(assistant, models, [{ role: "user", content: "hi", timestamp: Date.now() }])).rejects.toThrow(
      ContextLimitError,
    );

    try {
      await completeChatCompletion(assistant, models, [{ role: "user", content: "hi again", timestamp: Date.now() }]);
      throw new Error("expected rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(ContextLimitError);
      const contextError = error as ContextLimitError;
      expect(contextError.tokens).toBeGreaterThan(0);
      expect(contextError.limit).toBe(TINY_CONTEXT_WINDOW);
    }
  });

  test("streamChatCompletion surfaces the rejection as an SSE error chunk, not a thrown exception", async () => {
    const { faux, models, assistant } = setup({ contextStrategy: "error", contextWindow: TINY_CONTEXT_WINDOW });
    faux.setResponses([fauxAssistantMessage("hello there")]);

    const stream = streamChatCompletion(assistant, models, [{ role: "user", content: "hi", timestamp: Date.now() }]);
    const chunks = await collectChunks(stream);

    const errorChunk = chunks.find((c) => c.error !== undefined);
    expect(errorChunk).toBeDefined();
    expect(errorChunk.error.code).toBe("context_length_exceeded");
  });

  test("a Run that never overflows completes normally", async () => {
    const { faux, models, assistant } = setup({ contextStrategy: "error", contextWindow: 128_000 });
    faux.setResponses([fauxAssistantMessage("hello there")]);

    const { completion } = await completeChatCompletion(assistant, models, [{ role: "user", content: "hi", timestamp: Date.now() }]);
    expect(completion.choices[0]?.message.content).toBe("hello there");
  });
});

describe("Context strategy — \"compact\"", () => {
  test("keeps a Run alive across the window boundary via compaction + agent.continue(), surfaced on Activity", async () => {
    const { faux, models, assistant } = setup({ contextStrategy: "compact", contextWindow: TINY_CONTEXT_WINDOW, tools: [addTool] });
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("add", { a: 2, b: 3 }, { id: "call-1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("(compaction summary)"), // pi's own summarisation call
      fauxAssistantMessage("the sum is 5"),
    ]);

    const newMessagesByTurn: unknown[][] = [];
    const stream = streamChatCompletion(
      assistant,
      models,
      [{ role: "user", content: "add 2 and 3", timestamp: Date.now() }],
      [],
      (newMessages) => {
        newMessagesByTurn.push(newMessages);
      },
    );
    const chunks = await collectChunks(stream);

    // No SSE error — the Run survived the window boundary instead of being rejected.
    expect(chunks.find((c) => c.error !== undefined)).toBeUndefined();

    const content = chunks
      .map((c) => c.choices[0]?.delta.content)
      .filter((c: unknown): c is string => typeof c === "string")
      .join("");
    expect(content).toBe("the sum is 5");

    const activity = chunks.map((c) => c.choices[0]?.delta.pi_activity).filter(Boolean);
    expect(activity.some((a) => a.type === "compaction_start")).toBe(true);
    const compactionEnd = activity.find((a) => a.type === "compaction_end");
    expect(compactionEnd).toBeDefined();
    // Compaction's own summarisation call cost real tokens — surfaced, not silently dropped.
    expect(compactionEnd.usage?.totalTokens).toBeGreaterThan(0);

    // Exactly one finish chunk, from the true final turn (the toolUse-continuing turn that
    // triggered compaction never emits one — see run.ts's `stopReason === "toolUse"` guard).
    const finishChunks = chunks.filter((c) => c.choices[0]?.finish_reason);
    expect(finishChunks).toHaveLength(1);
    expect(finishChunks[0].choices[0].finish_reason).toBe("stop");

    // Persistence sees the full uncompacted trace (prompt echo, tool call, tool result, final
    // answer) even though the Agent's own live working set was compacted mid-Run.
    const persisted = newMessagesByTurn.flat() as { role: string }[];
    expect(persisted.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
  });

  test("completeChatCompletion folds compaction usage into the Run's aggregated pi_usage", async () => {
    const { faux, models, assistant } = setup({ contextStrategy: "compact", contextWindow: TINY_CONTEXT_WINDOW, tools: [addTool] });
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("add", { a: 2, b: 3 }, { id: "call-1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("(compaction summary)"),
      fauxAssistantMessage("the sum is 5"),
    ]);

    const { completion, newMessages } = await completeChatCompletion(assistant, models, [
      { role: "user", content: "add 2 and 3", timestamp: Date.now() },
    ]);

    expect(completion.choices[0]?.message.content).toBe("the sum is 5");
    // Three LLM calls happened: the toolUse turn, pi's own summarisation call, and the final
    // turn — proof compaction actually ran, not just that the Run produced normal turn usage.
    expect(faux.state.callCount).toBe(3);
    expect(completion.pi_usage.totalTokens).toBeGreaterThan(0);
    expect(newMessages.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
  });
});

describe("Context strategy — \"truncate\"", () => {
  test("drops the oldest whole turn from what the model sees, without touching the returned completion", async () => {
    const { faux, models, assistant } = setup({ contextStrategy: "truncate", contextWindow: TINY_CONTEXT_WINDOW });

    // pi's `keepRecentTokens` (20000) is a fixed budget independent of `contextWindow` — needs
    // genuinely large turns to see a whole turn actually get dropped, not just the overflow
    // check (which the tiny `contextWindow` alone already guarantees will trip).
    const oldTurnMarker = "OLDEST-TURN-MARKER";
    const recentTurnMarker = "RECENT-TURN-MARKER";
    const big = (marker: string) => `${marker} ${"x".repeat(120_000)}`;
    const transcript = [
      { role: "user" as const, content: big(oldTurnMarker), timestamp: 1 },
      {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: big(oldTurnMarker) }],
        api: "faux-test",
        provider: "faux-test",
        model: "faux-1",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop" as const,
        timestamp: 2,
      },
      { role: "user" as const, content: big(recentTurnMarker), timestamp: 3 },
      {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: big(recentTurnMarker) }],
        api: "faux-test",
        provider: "faux-test",
        model: "faux-1",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop" as const,
        timestamp: 4,
      },
    ];

    let sentMessages: { role: string; content: unknown }[] = [];
    faux.setResponses([
      (context) => {
        sentMessages = context.messages as { role: string; content: unknown }[];
        return fauxAssistantMessage("final answer");
      },
    ]);

    const { completion } = await completeChatCompletion(
      assistant,
      models,
      [{ role: "user", content: "one more question", timestamp: 5 }],
      transcript,
    );

    expect(completion.choices[0]?.message.content).toBe("final answer");

    const sentText = JSON.stringify(sentMessages);
    expect(sentText).not.toContain(oldTurnMarker);
    expect(sentText).toContain(recentTurnMarker);
    expect(sentText).toContain("one more question");
  });

  test("a Run that never overflows leaves the transcript untouched", async () => {
    const { faux, models, assistant } = setup({ contextStrategy: "truncate", contextWindow: 128_000 });
    let sentMessages: unknown[] = [];
    faux.setResponses([
      (context) => {
        sentMessages = context.messages;
        return fauxAssistantMessage("hi back");
      },
    ]);

    await completeChatCompletion(assistant, models, [{ role: "user", content: "hi", timestamp: Date.now() }]);
    expect(sentMessages).toHaveLength(1);
  });
});
