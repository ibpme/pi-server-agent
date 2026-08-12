import { afterEach, describe, expect, test } from "bun:test";
import type { Server } from "bun";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import { createServer } from "../src/server.ts";
import { createMemoryConversationStore } from "../src/conversations/memory-store.ts";
import type { ChatCompletion } from "../src/openai/completions.ts";
import type { OpenAIErrorEnvelope } from "../src/openai/errors.ts";
import { askQuestionTool } from "../src/tools/ask-question.ts";
import { addTool } from "../src/tools/add.ts";
import { findUnresolvedToolCalls } from "../src/tools/client.ts";
import type { Authenticator, ContextStrategy } from "../src/types.ts";

let server: Server<undefined> | undefined;

afterEach(() => {
  server?.stop(true);
  server = undefined;
});

const testAuthenticator: Authenticator = (req) => (req.headers.get("authorization") === "Bearer alice-key" ? { id: "alice" } : null);

function headers(): Record<string, string> {
  return { "content-type": "application/json", authorization: "Bearer alice-key" };
}

async function startTestServer(tools: AgentTool[] = [askQuestionTool], contextStrategy?: ContextStrategy) {
  const faux = fauxProvider({ provider: "test-faux", api: "test-faux" });
  const conversationStore = createMemoryConversationStore();
  server = await createServer({
    port: 0,
    providers: [faux.provider],
    conversationStore,
    authenticate: testAuthenticator,
    assistants: {
      "research-assistant": { systemPrompt: "You are helpful.", model: "test-faux/faux-1", tools, contextStrategy },
    },
  });
  return { server, faux, conversationStore };
}

function url(target: Server<undefined>, path: string): string {
  return new URL(path, target.url).toString();
}

function post(target: Server<undefined>, body: unknown): Promise<Response> {
  return fetch(url(target, "/v1/chat/completions"), { method: "POST", headers: headers(), body: JSON.stringify(body) });
}

async function collectChunks(response: Response) {
  const text = await response.text();
  return text
    .split("\n\n")
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice("data: ".length)));
}

const askCall = (id: string, question = "What is your favourite colour?") =>
  fauxToolCall("ask_question", { question, options: ["Blue", "Red"] }, { id });

describe("client-executed Tools — the outbound half", () => {
  test("stops the Run and reports the pending call as a real OpenAI tool_calls response", async () => {
    const { server: target, faux, conversationStore } = await startTestServer();
    faux.setResponses([fauxAssistantMessage([askCall("call-1")], { stopReason: "toolUse" })]);

    const response = await post(target, { model: "research-assistant", conversation_id: "c1", messages: [{ role: "user", content: "pick one" }] });
    expect(response.status).toBe(200);
    const body = (await response.json()) as ChatCompletion;

    expect(body.choices[0].finish_reason).toBe("tool_calls");
    expect(body.choices[0].message.tool_calls).toEqual([
      { id: "call-1", type: "function", function: { name: "ask_question", arguments: JSON.stringify({ question: "What is your favourite colour?", options: ["Blue", "Red"] }) } },
    ]);

    // The Transcript keeps the assistant toolUse message with the call still open (ADR-0003's
    // ADR-0006 note), and the placeholder result the no-op `execute` produced never lands.
    const transcript = (await conversationStore.load({ principal: { id: "alice" }, conversationId: "c1" })) as Message[];
    expect(transcript.some((message) => message.role === "toolResult")).toBe(false);
    expect(findUnresolvedToolCalls(transcript).map((call) => call.id)).toEqual(["call-1"]);
  });

  test("streams the pending call as a tool_calls delta with finish_reason on the final chunk", async () => {
    const { server: target, faux } = await startTestServer();
    faux.setResponses([fauxAssistantMessage([askCall("call-1")], { stopReason: "toolUse" })]);

    const response = await post(target, {
      model: "research-assistant",
      conversation_id: "c1",
      stream: true,
      messages: [{ role: "user", content: "pick one" }],
    });
    const chunks = await collectChunks(response);

    // The placeholder execution is not Activity — the caller is the one about to execute it.
    expect(chunks.every((c) => c.choices[0].delta.x_activity === undefined)).toBe(true);
    expect(chunks.filter((c) => c.choices[0].delta.role === "assistant")).toHaveLength(1);

    const toolCallChunks = chunks.filter((c) => c.choices[0].delta.tool_calls !== undefined);
    expect(toolCallChunks).toHaveLength(1);
    expect(toolCallChunks[0].choices[0].delta.tool_calls[0]).toMatchObject({ index: 0, id: "call-1", type: "function" });

    const finishChunks = chunks.filter((c) => c.choices[0].finish_reason !== null);
    expect(finishChunks).toHaveLength(1);
    expect(finishChunks[0].choices[0].finish_reason).toBe("tool_calls");
    expect(chunks.at(-1)).toBe(finishChunks[0]);
  });

  test("a mixed batch runs its server-executed Tool for real and still stops for the client one", async () => {
    const { server: target, faux, conversationStore } = await startTestServer([addTool, askQuestionTool]);
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("add", { a: 2, b: 3 }, { id: "call-add" }), askCall("call-ask")], { stopReason: "toolUse" }),
    ]);

    const response = await post(target, {
      model: "research-assistant",
      conversation_id: "c1",
      stream: true,
      messages: [{ role: "user", content: "add and ask" }],
    });
    const chunks = await collectChunks(response);

    // The server tool's Activity is real and lands before the finish chunk; the client tool's
    // placeholder execution stays off the Activity channel entirely.
    const activity = chunks.map((c) => c.choices[0].delta.x_activity).filter(Boolean);
    expect(activity.map((a) => a.toolName)).toEqual(["add", "add"]);
    const finishIndex = chunks.findIndex((c) => c.choices[0].finish_reason !== null);
    const lastActivityIndex = chunks.findLastIndex((c) => c.choices[0].delta.x_activity !== undefined);
    expect(lastActivityIndex).toBeLessThan(finishIndex);
    expect(chunks[finishIndex].choices[0].finish_reason).toBe("tool_calls");

    // The real `add` result is persisted; only the client tool's call stays open.
    const transcript = (await conversationStore.load({ principal: { id: "alice" }, conversationId: "c1" })) as Message[];
    const toolResults = transcript.filter((message) => message.role === "toolResult");
    expect(toolResults.map((result) => result.toolName)).toEqual(["add"]);
    expect(findUnresolvedToolCalls(transcript).map((call) => call.id)).toEqual(["call-ask"]);

    // Resuming a mixed batch leaves the batch fully resolved: one result per call, in the same
    // order as the calls, so the Transcript stays a valid provider context (ADR-0003) for
    // providers that match tool-use blocks against the results that follow them.
    faux.setResponses([fauxAssistantMessage("5, and blue.")]);
    const resumed = await post(target, {
      model: "research-assistant",
      conversation_id: "c1",
      messages: [{ role: "tool", tool_call_id: "call-ask", content: "Blue" }],
    });
    expect(resumed.status).toBe(200);

    const resolved = (await conversationStore.load({ principal: { id: "alice" }, conversationId: "c1" })) as Message[];
    expect(resolved.filter((message) => message.role === "toolResult").map((result) => result.toolCallId)).toEqual(["call-add", "call-ask"]);
    expect(findUnresolvedToolCalls(resolved)).toEqual([]);
  });

  test("reports the stopping turn's own token usage rather than zeros", async () => {
    const { server: target, faux } = await startTestServer();
    faux.setResponses([fauxAssistantMessage([askCall("call-1")], { stopReason: "toolUse" })]);

    const response = await post(target, { model: "research-assistant", conversation_id: "c1", messages: [{ role: "user", content: "pick one" }] });
    const body = (await response.json()) as ChatCompletion;

    // A caller billing off x_usage would otherwise silently undercount every round-trip.
    expect(body.usage.total_tokens).toBeGreaterThan(0);
    expect(body.x_usage.totalTokens).toBe(body.usage.total_tokens);
  });
});

describe("client-executed Tools — the inbound half", () => {
  async function pendingConversation(tools?: AgentTool[]) {
    const started = await startTestServer(tools);
    started.faux.setResponses([fauxAssistantMessage([askCall("call-1")], { stopReason: "toolUse" })]);
    await post(started.server, { model: "research-assistant", conversation_id: "c1", messages: [{ role: "user", content: "pick one" }] });
    return started;
  }

  test("a tool message resumes the Run via continue() and persists the answer", async () => {
    const { server: target, faux, conversationStore } = await pendingConversation();
    faux.setResponses([fauxAssistantMessage("Blue it is.")]);

    const response = await post(target, {
      model: "research-assistant",
      conversation_id: "c1",
      messages: [{ role: "tool", tool_call_id: "call-1", content: "Blue" }],
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as ChatCompletion;
    expect(body.choices[0].finish_reason).toBe("stop");
    expect(body.choices[0].message.content).toBe("Blue it is.");

    const transcript = (await conversationStore.load({ principal: { id: "alice" }, conversationId: "c1" })) as Message[];
    const toolResult = transcript.find((message) => message.role === "toolResult");
    expect(toolResult).toMatchObject({ toolCallId: "call-1", toolName: "ask_question", isError: false });
    expect(toolResult?.role === "toolResult" && toolResult.content[0]).toEqual({ type: "text", text: "Blue" });
    // The resumed Run echoes nothing, so the transcript gains exactly the answer plus the reply.
    expect(transcript.at(-1)).toMatchObject({ role: "assistant" });
    expect(findUnresolvedToolCalls(transcript)).toEqual([]);
  });

  test("a streaming resume announces the role once, finishes with stop, and persists the answer once", async () => {
    const { server: target, faux, conversationStore } = await pendingConversation();
    faux.setResponses([fauxAssistantMessage("Blue it is.")]);

    const response = await post(target, {
      model: "research-assistant",
      conversation_id: "c1",
      stream: true,
      messages: [{ role: "tool", tool_call_id: "call-1", content: "Blue" }],
    });
    const chunks = await collectChunks(response);

    // `continue()` echoes no input, so `echoesRemaining` starts at zero and the generated
    // message is the first one to reach the mapper — exactly one role chunk, no swallowing.
    expect(chunks.filter((c) => c.choices[0].delta.role === "assistant")).toHaveLength(1);
    const content = chunks
      .map((c) => c.choices[0].delta.content)
      .filter((c: unknown): c is string => typeof c === "string")
      .join("");
    expect(content).toBe("Blue it is.");
    const finishChunks = chunks.filter((c) => c.choices[0].finish_reason !== null);
    expect(finishChunks).toHaveLength(1);
    expect(finishChunks[0].choices[0].finish_reason).toBe("stop");

    // A continuation's `agent_end` reports only its own delta, so the seeded answer is persisted
    // from `resumeResults` alone — exactly once, not zero times and not twice.
    const transcript = (await conversationStore.load({ principal: { id: "alice" }, conversationId: "c1" })) as Message[];
    expect(transcript.filter((message) => message.role === "toolResult" && message.toolCallId === "call-1")).toHaveLength(1);
    expect(findUnresolvedToolCalls(transcript)).toEqual([]);
  });

  test("rejects a tool message with null content rather than resuming on an empty answer", async () => {
    const { server: target } = await pendingConversation();

    const response = await post(target, {
      model: "research-assistant",
      conversation_id: "c1",
      messages: [{ role: "tool", tool_call_id: "call-1", content: null }],
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as OpenAIErrorEnvelope).error.message).toContain("call-1");
  });

  test("x_is_error records a dismissal as a real error tool result", async () => {
    const { server: target, faux, conversationStore } = await pendingConversation();
    faux.setResponses([fauxAssistantMessage("No problem.")]);

    await post(target, {
      model: "research-assistant",
      conversation_id: "c1",
      messages: [{ role: "tool", tool_call_id: "call-1", content: "User dismissed the question without answering.", x_is_error: true }],
    });

    const transcript = (await conversationStore.load({ principal: { id: "alice" }, conversationId: "c1" })) as Message[];
    expect(transcript.find((message) => message.role === "toolResult")).toMatchObject({ isError: true });
  });

  test("rejects a tool_call_id the server never issued — the client-tool-injection guard", async () => {
    const { server: target } = await pendingConversation();

    const response = await post(target, {
      model: "research-assistant",
      conversation_id: "c1",
      messages: [{ role: "tool", tool_call_id: "forged-1", content: "Blue" }],
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as OpenAIErrorEnvelope).error.message).toContain("forged-1");
  });

  test("rejects a tool message on an Ephemeral request", async () => {
    const { server: target } = await startTestServer();

    const response = await post(target, { model: "research-assistant", messages: [{ role: "tool", tool_call_id: "call-1", content: "Blue" }] });
    expect(response.status).toBe(400);
    expect(((await response.json()) as OpenAIErrorEnvelope).error.message).toContain("conversation_id");
  });

  test("a new user turn instead of an answer closes the abandoned call and proceeds", async () => {
    const { server: target, faux, conversationStore } = await pendingConversation();
    faux.setResponses([fauxAssistantMessage("Understood, moving on.")]);

    const response = await post(target, {
      model: "research-assistant",
      conversation_id: "c1",
      messages: [{ role: "user", content: "never mind, summarise instead" }],
    });
    expect(response.status).toBe(200);
    expect(((await response.json()) as ChatCompletion).choices[0].finish_reason).toBe("stop");

    // ADR-0003 validity: the abandoned call gets a synthetic error result rather than being left
    // open, so the Conversation is never bricked against a provider that rejects an unmatched
    // tool call — and the abandonment stays legible to the model.
    const transcript = (await conversationStore.load({ principal: { id: "alice" }, conversationId: "c1" })) as Message[];
    expect(transcript.find((message) => message.role === "toolResult")).toMatchObject({ toolCallId: "call-1", isError: true });
    expect(findUnresolvedToolCalls(transcript)).toEqual([]);
  });

  test("the resumed Run can stop again on a second client-executed call", async () => {
    const { server: target, faux } = await pendingConversation();
    faux.setResponses([fauxAssistantMessage([askCall("call-2", "Which shade?")], { stopReason: "toolUse" })]);

    const response = await post(target, {
      model: "research-assistant",
      conversation_id: "c1",
      messages: [{ role: "tool", tool_call_id: "call-1", content: "Blue" }],
    });
    const body = (await response.json()) as ChatCompletion;
    expect(body.choices[0].finish_reason).toBe("tool_calls");
    expect(body.choices[0].message.tool_calls?.[0]?.id).toBe("call-2");
  });

  test("keeps the single-Run-per-Conversation slot released when validation rejects the request", async () => {
    const { server: target, faux } = await pendingConversation();

    const rejected = await post(target, {
      model: "research-assistant",
      conversation_id: "c1",
      messages: [{ role: "tool", tool_call_id: "forged-1", content: "Blue" }],
    });
    expect(rejected.status).toBe(400);

    // A leaked reservation would surface here as 409 run_in_progress.
    faux.setResponses([fauxAssistantMessage("Blue it is.")]);
    const accepted = await post(target, {
      model: "research-assistant",
      conversation_id: "c1",
      messages: [{ role: "tool", tool_call_id: "call-1", content: "Blue" }],
    });
    expect(accepted.status).toBe(200);
  });
});
