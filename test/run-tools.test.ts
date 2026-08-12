import { describe, expect, test } from "bun:test";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { completeChatCompletion, streamChatCompletion } from "../src/run.ts";
import { addTool } from "../src/tools/add.ts";
import { DEFAULT_TOOL_CONCURRENCY, DEFAULT_TOOL_MAX_OUTPUT_BYTES, DEFAULT_TOOL_TIMEOUT_MS } from "../src/tools/safety.ts";
import type { ResolvedAssistant, ToolSafetyOptions } from "../src/types.ts";

function setup(tools: AgentTool[], toolSafety: Partial<ToolSafetyOptions> = {}) {
  const faux = fauxProvider({ provider: "faux-test", api: "faux-test" });
  const models = createModels();
  models.setProvider(faux.provider);
  const assistant: ResolvedAssistant = {
    name: "research-assistant",
    systemPrompt: "You are helpful.",
    model: faux.getModel(),
    thinkingLevel: "off",
    tools,
    toolSafety: {
      timeoutMs: toolSafety.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS,
      maxOutputBytes: toolSafety.maxOutputBytes ?? DEFAULT_TOOL_MAX_OUTPUT_BYTES,
      concurrency: toolSafety.concurrency ?? DEFAULT_TOOL_CONCURRENCY,
    },
    contextStrategy: "error",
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

describe("streamChatCompletion — server-owned tool loop", () => {
  test("runs a scripted multi-turn tool call to completion, reporting it as Activity instead of content", async () => {
    const { faux, models, assistant } = setup([addTool]);
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("add", { a: 2, b: 3 }, { id: "call-1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("the sum is 5"),
    ]);

    const stream = streamChatCompletion(assistant, models, [{ role: "user", content: "add 2 and 3", timestamp: Date.now() }]);
    const chunks = await collectChunks(stream);

    // Hidden tool traffic never lands in delta.content.
    const content = chunks
      .map((c) => c.choices[0].delta.content)
      .filter((c: unknown): c is string => typeof c === "string")
      .join("");
    expect(content).toBe("the sum is 5");

    // ...but is observable as namespaced Activity.
    const activity = chunks.map((c) => c.choices[0].delta.x_activity).filter(Boolean);
    expect(activity.map((a) => a.type)).toEqual(["tool_start", "tool_end"]);
    expect(activity[0]).toMatchObject({ toolCallId: "call-1", toolName: "add", args: { a: 2, b: 3 } });
    expect(activity[1]).toMatchObject({ toolCallId: "call-1", toolName: "add", isError: false });

    // Exactly one role announcement and one finish_reason chunk for the whole Run, and for a
    // server-executed Tool it is never "tool_calls" — the caller is not asked to execute
    // anything. The opt-in exception is a client-executed Tool (ADR-0006), covered in
    // `run-client-tools.test.ts`.
    expect(chunks.filter((c) => c.choices[0].delta.role === "assistant")).toHaveLength(1);
    const finishChunks = chunks.filter((c) => c.choices[0].finish_reason !== null);
    expect(finishChunks).toHaveLength(1);
    expect(finishChunks[0].choices[0].finish_reason).toBe("stop");
  });

  test("a thrown tool error becomes an isError Activity result without failing the Run", async () => {
    const throwingTool: AgentTool = {
      name: "explode",
      label: "Explode",
      description: "Always throws.",
      parameters: { type: "object", properties: {} } as never,
      execute: async () => {
        throw new Error("tool blew up");
      },
    };
    const { faux, models, assistant } = setup([throwingTool]);
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("explode", {}, { id: "call-1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("recovered"),
    ]);

    const stream = streamChatCompletion(assistant, models, [{ role: "user", content: "go", timestamp: Date.now() }]);
    const chunks = await collectChunks(stream);

    const activity = chunks.map((c) => c.choices[0].delta.x_activity).filter(Boolean);
    const end = activity.find((a) => a.type === "tool_end");
    expect(end).toMatchObject({ isError: true });

    const finishChunks = chunks.filter((c) => c.choices[0].finish_reason !== null);
    expect(finishChunks).toHaveLength(1);
    expect(finishChunks[0].choices[0].finish_reason).toBe("stop");
    const content = chunks
      .map((c) => c.choices[0].delta.content)
      .filter((c: unknown): c is string => typeof c === "string")
      .join("");
    expect(content).toBe("recovered");
  });

  test("a hanging tool is killed by its timeout and the model receives an error result", async () => {
    const hangingTool: AgentTool = {
      name: "hang",
      label: "Hang",
      description: "Never resolves.",
      parameters: { type: "object", properties: {} } as never,
      execute: () => new Promise<AgentToolResult<unknown>>(() => {}),
    };
    const { faux, models, assistant } = setup([hangingTool], { timeoutMs: 20 });
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("hang", {}, { id: "call-1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("recovered from timeout"),
    ]);

    const stream = streamChatCompletion(assistant, models, [{ role: "user", content: "go", timestamp: Date.now() }]);
    const chunks = await collectChunks(stream);

    const activity = chunks.map((c) => c.choices[0].delta.x_activity).filter(Boolean);
    const end = activity.find((a) => a.type === "tool_end");
    expect(end).toMatchObject({ isError: true });

    const content = chunks
      .map((c) => c.choices[0].delta.content)
      .filter((c: unknown): c is string => typeof c === "string")
      .join("");
    expect(content).toBe("recovered from timeout");
  });

  test("a tool returning oversized output is truncated rather than overflowing context", async () => {
    const bigTool: AgentTool = {
      name: "big",
      label: "Big",
      description: "Returns a huge result.",
      parameters: { type: "object", properties: {} } as never,
      execute: async () => ({ content: [{ type: "text", text: "x".repeat(10_000) }], details: {} }),
    };
    const { faux, models, assistant } = setup([bigTool], { maxOutputBytes: 100 });
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("big", {}, { id: "call-1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);

    const stream = streamChatCompletion(assistant, models, [{ role: "user", content: "go", timestamp: Date.now() }]);
    const chunks = await collectChunks(stream);

    const activity = chunks.map((c) => c.choices[0].delta.x_activity).filter(Boolean);
    const end = activity.find((a) => a.type === "tool_end");
    const resultContent = (end?.result as { content: { type: string; text: string }[] }).content;
    expect(resultContent[0]?.text.length).toBeLessThan(10_000);
    expect(resultContent[0]?.text).toContain("truncated");
  });
});

describe("completeChatCompletion — server-owned tool loop", () => {
  test("resolves a scripted tool call and returns only the final assistant turn", async () => {
    const { faux, models, assistant } = setup([addTool]);
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("add", { a: 10, b: 4 }, { id: "call-1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("the sum is 14"),
    ]);

    const { completion } = await completeChatCompletion(assistant, models, [{ role: "user", content: "add 10 and 4", timestamp: Date.now() }]);

    expect(completion.choices[0]?.message.content).toBe("the sum is 14");
    expect(completion.choices[0]?.finish_reason).toBe("stop");
    // Usage sums across both turns (the tool-call turn and the final turn).
    expect(completion.usage.total_tokens).toBeGreaterThan(0);
  });
});
