import { describe, expect, test } from "bun:test";
import { createModels } from "@earendil-works/pi-ai";
import type { Agent } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { completeChatCompletion, streamChatCompletion } from "../src/run.ts";
import { DEFAULT_TOOL_CONCURRENCY, DEFAULT_TOOL_MAX_OUTPUT_BYTES, DEFAULT_TOOL_TIMEOUT_MS } from "../src/tools/safety.ts";
import type { ResolvedAssistant } from "../src/types.ts";

function setup() {
  const faux = fauxProvider({ provider: "faux-test", api: "faux-test" });
  const models = createModels();
  models.setProvider(faux.provider);
  const assistant: ResolvedAssistant = {
    name: "research-assistant",
    systemPrompt: "You are helpful.",
    model: faux.getModel(),
    thinkingLevel: "off",
    tools: [],
    toolSafety: { timeoutMs: DEFAULT_TOOL_TIMEOUT_MS, maxOutputBytes: DEFAULT_TOOL_MAX_OUTPUT_BYTES, concurrency: DEFAULT_TOOL_CONCURRENCY },
    contextStrategy: "error",
  };
  return { faux, models, assistant };
}

describe("completeChatCompletion", () => {
  test("returns the assistant's final text, model name, and usage", async () => {
    const { faux, models, assistant } = setup();
    faux.setResponses([fauxAssistantMessage("hello there")]);

    const { completion } = await completeChatCompletion(assistant, models, [{ role: "user", content: "hi", timestamp: Date.now() }]);

    expect(completion.object).toBe("chat.completion");
    expect(completion.model).toBe("research-assistant");
    expect(completion.choices[0]?.message).toEqual({ role: "assistant", content: "hello there" });
    expect(completion.choices[0]?.finish_reason).toBe("stop");
    expect(completion.usage.total_tokens).toBeGreaterThan(0);
    expect(completion.pi_usage.totalTokens).toBe(completion.usage.total_tokens);
  });

  test("honors multi-turn history in the prompt array", async () => {
    const { faux, models, assistant } = setup();
    faux.setResponses([fauxAssistantMessage("second answer")]);

    const { completion } = await completeChatCompletion(assistant, models, [
      { role: "user", content: "first question", timestamp: Date.now() },
      {
        role: "assistant",
        content: [{ type: "text", text: "first answer" }],
        api: "faux-test",
        provider: "faux-test",
        model: "faux-1",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: Date.now(),
      },
      { role: "user", content: "second question", timestamp: Date.now() },
    ]);

    expect(completion.choices[0]?.message.content).toBe("second answer");
  });
});

describe("streamChatCompletion", () => {
  test("streams a role chunk, content deltas, a finish_reason chunk, then [DONE]", async () => {
    const { faux, models, assistant } = setup();
    faux.setResponses([fauxAssistantMessage("hi")]);

    const stream = streamChatCompletion(assistant, models, [{ role: "user", content: "hi", timestamp: Date.now() }]);
    const text = await new Response(stream).text();

    expect(text.endsWith("data: [DONE]\n\n")).toBe(true);
    const lines = text
      .split("\n\n")
      .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
      .map((line) => JSON.parse(line.slice("data: ".length)));

    expect(lines[0].choices[0].delta).toEqual({ role: "assistant" });
    expect(lines[0].object).toBe("chat.completion.chunk");
    expect(lines[0].model).toBe("research-assistant");

    const finalChunk = lines.at(-1);
    expect(finalChunk.choices[0].finish_reason).toBe("stop");
    expect(finalChunk.choices[0].delta).toEqual({});

    const reconstructed = lines
      .map((chunk) => chunk.choices[0].delta.content)
      .filter((content: unknown): content is string => typeof content === "string")
      .join("");
    expect(reconstructed).toBe("hi");
  });

  test("every chunk shares the same completion id", async () => {
    const { faux, models, assistant } = setup();
    faux.setResponses([fauxAssistantMessage("hi there")]);

    const stream = streamChatCompletion(assistant, models, [{ role: "user", content: "hi", timestamp: Date.now() }]);
    const text = await new Response(stream).text();
    const ids = new Set(
      text
        .split("\n\n")
        .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
        .map((line) => JSON.parse(line.slice("data: ".length)).id),
    );
    expect(ids.size).toBe(1);
  });

  test("skips prompt-echo turns and only streams the freshly generated response", async () => {
    const { faux, models, assistant } = setup();
    faux.setResponses([fauxAssistantMessage("second answer")]);

    const stream = streamChatCompletion(assistant, models, [
      { role: "user", content: "first question", timestamp: Date.now() },
      {
        role: "assistant",
        content: [{ type: "text", text: "first answer" }],
        api: "faux-test",
        provider: "faux-test",
        model: "faux-1",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: Date.now(),
      },
      { role: "user", content: "second question", timestamp: Date.now() },
    ]);
    const text = await new Response(stream).text();

    const chunks = text
      .split("\n\n")
      .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
      .map((line) => JSON.parse(line.slice("data: ".length)));

    // Exactly one role announcement and one finish_reason chunk — the two prompt-echo
    // messages must not produce their own role/finish chunks.
    expect(chunks.filter((c) => c.choices[0].delta.role === "assistant")).toHaveLength(1);
    expect(chunks.filter((c) => c.choices[0].finish_reason === "stop")).toHaveLength(1);
    const content = chunks.map((c) => c.choices[0].delta.content).filter((c: unknown): c is string => typeof c === "string").join("");
    expect(content).toBe("second answer");
  });
});

describe("RunControl", () => {
  test("completeChatCompletion: onAgentReady fires before the prompt starts, onSettled fires once the Run ends", async () => {
    const { faux, models, assistant } = setup();
    faux.setResponses([fauxAssistantMessage("hi")]);

    const calls: string[] = [];
    let readyAgent: Agent | undefined;
    await completeChatCompletion(assistant, models, [{ role: "user", content: "hi", timestamp: Date.now() }], [], {
      onAgentReady: (agent) => {
        calls.push("ready");
        readyAgent = agent;
        // No Run has been driven through this Agent yet.
        expect(agent.state.messages).toHaveLength(0);
      },
      onSettled: () => calls.push("settled"),
    });

    expect(calls).toEqual(["ready", "settled"]);
    expect(readyAgent).toBeDefined();
  });

  test("completeChatCompletion: an aborted signal cancels the Run and still settles cleanly", async () => {
    const { faux, models, assistant } = setup();
    faux.setResponses([fauxAssistantMessage("hi")]);

    const controller = new AbortController();
    controller.abort();
    let settled = false;

    const { completion } = await completeChatCompletion(assistant, models, [{ role: "user", content: "hi", timestamp: Date.now() }], [], {
      signal: controller.signal,
      onSettled: () => {
        settled = true;
      },
    });

    expect(settled).toBe(true);
    // `finish_reason` alone can't distinguish this from a normal completion (both an "aborted"
    // and a real "stop" map to the same OpenAI value) — assert on content instead: an
    // already-aborted signal must short-circuit the Run before the scripted response is used.
    expect(completion.choices[0]?.message.content).not.toBe("hi");
  });

  test("streamChatCompletion: onAgentReady/onSettled bracket the Run, and signal abort cancels it", async () => {
    const { faux, models, assistant } = setup();
    faux.setResponses([fauxAssistantMessage("hi")]);

    const controller = new AbortController();
    const calls: string[] = [];
    const stream = streamChatCompletion(assistant, models, [{ role: "user", content: "hi", timestamp: Date.now() }], [], undefined, {
      signal: controller.signal,
      onAgentReady: (agent) => {
        calls.push("ready");
        agent.abort();
      },
      onSettled: () => calls.push("settled"),
    });

    await new Response(stream).text();
    expect(calls).toEqual(["ready", "settled"]);
  });
});
