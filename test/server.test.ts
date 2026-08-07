import { afterEach, describe, expect, test } from "bun:test";
import type { Server } from "bun";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { createServer } from "../src/server.ts";
import { createMemoryConversationStore } from "../src/conversations/memory-store.ts";
import type { ConversationStore } from "../src/conversations/store.ts";
import type { Authenticator } from "../src/types.ts";
import type { OpenAIErrorEnvelope } from "../src/openai/errors.ts";
import type { ChatCompletion } from "../src/openai/completions.ts";

let server: Server<undefined> | undefined;

afterEach(() => {
  server?.stop(true);
  server = undefined;
});

/** Fixed test Principals — avoids relying on the env-var default across the suite. */
const TEST_KEYS: Record<string, string> = { "alice-key": "alice", "bob-key": "bob" };
const testAuthenticator: Authenticator = (req) => {
  const header = req.headers.get("authorization");
  const token = header?.match(/^Bearer\s+(.+)$/i)?.[1];
  const principalId = token ? TEST_KEYS[token] : undefined;
  return principalId ? { id: principalId } : null;
};

function authHeaders(key: string): Record<string, string> {
  return { "content-type": "application/json", authorization: `Bearer ${key}` };
}

async function startTestServer(
  overrides: { thinkingLevel?: "off" | "high"; tools?: AgentTool[] } = {},
  serverOverrides: { conversationStore?: ConversationStore; authenticate?: Authenticator } = {},
) {
  const faux = fauxProvider({ provider: "test-faux", api: "test-faux" });
  const conversationStore = serverOverrides.conversationStore ?? createMemoryConversationStore();
  server = await createServer({
    port: 0,
    providers: [faux.provider],
    conversationStore,
    authenticate: serverOverrides.authenticate ?? testAuthenticator,
    assistants: {
      "research-assistant": {
        systemPrompt: "You are a helpful research assistant.",
        model: "test-faux/faux-1",
        ...overrides,
      },
    },
  });
  return { server, faux, conversationStore };
}

function url(server: Server<undefined>, path: string): string {
  return new URL(path, server.url).toString();
}

describe("GET /v1/models", () => {
  test("returns the Assistant roster, not the underlying LLM catalogue", async () => {
    const { server } = await startTestServer();
    const response = await fetch(url(server, "/v1/models"));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { object: string; data: { id: string; object: string }[] };
    expect(body.object).toBe("list");
    expect(body.data).toEqual([expect.objectContaining({ id: "research-assistant", object: "model" })]);
  });
});

describe("POST /v1/chat/completions", () => {
  test("non-streaming: a stock request gets back a correct ChatCompletion", async () => {
    const { server, faux } = await startTestServer();
    faux.setResponses([fauxAssistantMessage("Hello! How can I help?")]);

    const response = await fetch(url(server, "/v1/chat/completions"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "research-assistant", messages: [{ role: "user", content: "hi" }] }),
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as ChatCompletion;
    expect(body.object).toBe("chat.completion");
    expect(body.model).toBe("research-assistant");
    expect(body.choices[0].message).toEqual({ role: "assistant", content: "Hello! How can I help?" });
    expect(body.choices[0].finish_reason).toBe("stop");
    expect(body.usage.total_tokens).toBeGreaterThan(0);
    expect(body.pi_usage).toBeDefined();
  });

  test("streaming: emits SSE chunks through the real HTTP handler and ends with [DONE]", async () => {
    const { server, faux } = await startTestServer();
    faux.setResponses([fauxAssistantMessage("streamed reply")]);

    const response = await fetch(url(server, "/v1/chat/completions"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "research-assistant", messages: [{ role: "user", content: "hi" }], stream: true }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const text = await response.text();
    expect(text.endsWith("data: [DONE]\n\n")).toBe(true);

    const chunks = text
      .split("\n\n")
      .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
      .map((line) => JSON.parse(line.slice("data: ".length)));
    expect(chunks[0].choices[0].delta).toEqual({ role: "assistant" });
    expect(chunks.at(-1).choices[0].finish_reason).toBe("stop");
    const content = chunks
      .map((c) => c.choices[0].delta.content)
      .filter((c: unknown): c is string => typeof c === "string")
      .join("");
    expect(content).toBe("streamed reply");
  });

  test("unknown Assistant name returns a 404 OpenAI error envelope", async () => {
    const { server } = await startTestServer();
    const response = await fetch(url(server, "/v1/chat/completions"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "no-such-assistant", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(response.status).toBe(404);
    const body = (await response.json()) as OpenAIErrorEnvelope;
    expect(body.error.code).toBe("model_not_found");
  });

  test("missing messages returns a 400 OpenAI error envelope", async () => {
    const { server } = await startTestServer();
    const response = await fetch(url(server, "/v1/chat/completions"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "research-assistant" }),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as OpenAIErrorEnvelope;
    expect(body.error.type).toBe("invalid_request_error");
  });

  test("malformed JSON body returns a 400 OpenAI error envelope", async () => {
    const { server } = await startTestServer();
    const response = await fetch(url(server, "/v1/chat/completions"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    expect(response.status).toBe(400);
  });

  test("a conversation ending on an assistant message is rejected", async () => {
    const { server } = await startTestServer();
    const response = await fetch(url(server, "/v1/chat/completions"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "research-assistant",
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "hello" },
        ],
      }),
    });
    expect(response.status).toBe(400);
  });

  test("unknown routes return 404", async () => {
    const { server } = await startTestServer();
    const response = await fetch(url(server, "/not-a-real-route"));
    expect(response.status).toBe(404);
  });
});

describe("Conversations (conversation_id)", () => {
  test("omitting conversation_id persists nothing — a pure Ephemeral request", async () => {
    const { server, faux, conversationStore } = await startTestServer();
    faux.setResponses([fauxAssistantMessage("hi")]);

    await fetch(url(server, "/v1/chat/completions"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "research-assistant", messages: [{ role: "user", content: "hi" }] }),
    });

    const stored = await conversationStore.load({ principal: { id: "alice" }, conversationId: "should-not-exist" });
    expect(stored).toBeUndefined();
  });

  test("a conversation_id with no Authorization header is rejected with 401", async () => {
    const { server } = await startTestServer();
    const response = await fetch(url(server, "/v1/chat/completions"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "research-assistant", conversation_id: "conv-1", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(response.status).toBe(401);
    const body = (await response.json()) as OpenAIErrorEnvelope;
    expect(body.error.code).toBe("unauthorized");
  });

  test("a naive client resending its whole history gets the reconciled Transcript, not its own replayed prefix", async () => {
    const { server, faux } = await startTestServer();
    faux.setResponses([fauxAssistantMessage("first answer")]);

    const first = await fetch(url(server, "/v1/chat/completions"), {
      method: "POST",
      headers: authHeaders("alice-key"),
      body: JSON.stringify({ model: "research-assistant", conversation_id: "conv-1", messages: [{ role: "user", content: "first question" }] }),
    });
    expect(first.status).toBe(200);
    expect(((await first.json()) as ChatCompletion).choices[0]?.message.content).toBe("first answer");

    // Record exactly what the model received for the second call.
    let secondCallMessages: unknown[] = [];
    faux.setResponses([
      (context) => {
        secondCallMessages = context.messages;
        return fauxAssistantMessage("second answer");
      },
    ]);

    // A naive client resends garbage as a "prefix" plus a corrupted first turn — none of it
    // should reach the model or the stored Transcript, only the trailing user turn.
    const second = await fetch(url(server, "/v1/chat/completions"), {
      method: "POST",
      headers: authHeaders("alice-key"),
      body: JSON.stringify({
        model: "research-assistant",
        conversation_id: "conv-1",
        messages: [
          { role: "user", content: "this prefix should be ignored" },
          { role: "assistant", content: "so should this" },
          { role: "user", content: "second question" },
        ],
      }),
    });
    expect(second.status).toBe(200);
    expect(((await second.json()) as ChatCompletion).choices[0]?.message.content).toBe("second answer");

    // The model saw the real stored history (first Q&A) plus only the trailing user turn — never
    // the client's replayed "prefix should be ignored" / "so should this" messages.
    expect(secondCallMessages).toHaveLength(4);
    expect(secondCallMessages[0]).toMatchObject({ role: "user", content: "first question" });
    expect(secondCallMessages[2]).toMatchObject({ role: "user", content: "second question" });
  });

  test("two Principals using the identical conversation_id address two unrelated Conversations", async () => {
    const { server, faux } = await startTestServer();
    faux.setResponses([fauxAssistantMessage("alice's answer")]);
    await fetch(url(server, "/v1/chat/completions"), {
      method: "POST",
      headers: authHeaders("alice-key"),
      body: JSON.stringify({ model: "research-assistant", conversation_id: "shared-id", messages: [{ role: "user", content: "alice's question" }] }),
    });

    faux.setResponses([fauxAssistantMessage("bob's answer")]);
    await fetch(url(server, "/v1/chat/completions"), {
      method: "POST",
      headers: authHeaders("bob-key"),
      body: JSON.stringify({ model: "research-assistant", conversation_id: "shared-id", messages: [{ role: "user", content: "bob's question" }] }),
    });

    const aliceConversation = await fetch(url(server, "/v1/conversations/shared-id"), { headers: authHeaders("alice-key") });
    const aliceBody = (await aliceConversation.json()) as { messages: { role: string; content: unknown }[] };
    expect(aliceBody.messages).toHaveLength(2);
    expect(aliceBody.messages[0]).toMatchObject({ role: "user", content: "alice's question" });

    const bobConversation = await fetch(url(server, "/v1/conversations/shared-id"), { headers: authHeaders("bob-key") });
    const bobBody = (await bobConversation.json()) as { messages: { role: string; content: unknown }[] };
    expect(bobBody.messages).toHaveLength(2);
    expect(bobBody.messages[0]).toMatchObject({ role: "user", content: "bob's question" });
  });

  test("hidden tool traffic is persisted in the Transcript but invisible to the caller", async () => {
    const { addTool } = await import("../src/tools/add.ts");
    const { fauxToolCall } = await import("@earendil-works/pi-ai/providers/faux");
    const { server, faux } = await startTestServer({ tools: [addTool] });
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("add", { a: 2, b: 3 }, { id: "call-1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("the sum is 5"),
    ]);

    const response = await fetch(url(server, "/v1/chat/completions"), {
      method: "POST",
      headers: authHeaders("alice-key"),
      body: JSON.stringify({ model: "research-assistant", conversation_id: "conv-tools", messages: [{ role: "user", content: "add 2 and 3" }] }),
    });
    const completion = (await response.json()) as ChatCompletion;
    // Callers never see tool traffic — only the final text.
    expect(completion.choices[0]?.message.content).toBe("the sum is 5");

    const conversation = await fetch(url(server, "/v1/conversations/conv-tools"), { headers: authHeaders("alice-key") });
    const body = (await conversation.json()) as { messages: { role: string }[] };
    expect(body.messages.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
  });

  test("hidden tool traffic is re-fed to the model on the next turn", async () => {
    const { addTool } = await import("../src/tools/add.ts");
    const { fauxToolCall } = await import("@earendil-works/pi-ai/providers/faux");
    const { server, faux } = await startTestServer({ tools: [addTool] });
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("add", { a: 2, b: 3 }, { id: "call-1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("the sum is 5"),
    ]);
    await fetch(url(server, "/v1/chat/completions"), {
      method: "POST",
      headers: authHeaders("alice-key"),
      body: JSON.stringify({ model: "research-assistant", conversation_id: "conv-tools-refeed", messages: [{ role: "user", content: "add 2 and 3" }] }),
    });

    // The second turn's very first LLM call must already see the first turn's hidden tool
    // traffic (the toolCall + toolResult), not just its final text.
    let firstCallRoles: string[] = [];
    faux.setResponses([
      (context) => {
        firstCallRoles = context.messages.map((m) => m.role);
        return fauxAssistantMessage("got it");
      },
    ]);
    await fetch(url(server, "/v1/chat/completions"), {
      method: "POST",
      headers: authHeaders("alice-key"),
      body: JSON.stringify({ model: "research-assistant", conversation_id: "conv-tools-refeed", messages: [{ role: "user", content: "thanks" }] }),
    });

    expect(firstCallRoles).toEqual(["user", "assistant", "toolResult", "assistant", "user"]);
  });

  test("streaming persists the Transcript too, before the stream closes", async () => {
    const { server, faux } = await startTestServer();
    faux.setResponses([fauxAssistantMessage("streamed answer")]);

    const response = await fetch(url(server, "/v1/chat/completions"), {
      method: "POST",
      headers: authHeaders("alice-key"),
      body: JSON.stringify({ model: "research-assistant", conversation_id: "conv-stream", messages: [{ role: "user", content: "hi" }], stream: true }),
    });
    await response.text();

    const conversation = await fetch(url(server, "/v1/conversations/conv-stream"), { headers: authHeaders("alice-key") });
    const body = (await conversation.json()) as { messages: { role: string }[] };
    expect(body.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  });
});

describe("GET/DELETE /v1/conversations/:id", () => {
  test("GET on a Conversation that was never created returns 404", async () => {
    const { server } = await startTestServer();
    const response = await fetch(url(server, "/v1/conversations/never-created"), { headers: authHeaders("alice-key") });
    expect(response.status).toBe(404);
  });

  test("GET with no Authorization header returns 401", async () => {
    const { server } = await startTestServer();
    const response = await fetch(url(server, "/v1/conversations/anything"));
    expect(response.status).toBe(401);
  });

  test("DELETE removes a Conversation; a second DELETE 404s", async () => {
    const { server, faux } = await startTestServer();
    faux.setResponses([fauxAssistantMessage("hi")]);
    await fetch(url(server, "/v1/chat/completions"), {
      method: "POST",
      headers: authHeaders("alice-key"),
      body: JSON.stringify({ model: "research-assistant", conversation_id: "to-delete", messages: [{ role: "user", content: "hi" }] }),
    });

    const first = await fetch(url(server, "/v1/conversations/to-delete"), { method: "DELETE", headers: authHeaders("alice-key") });
    expect(first.status).toBe(204);

    const second = await fetch(url(server, "/v1/conversations/to-delete"), { method: "DELETE", headers: authHeaders("alice-key") });
    expect(second.status).toBe(404);
  });
});

describe("createServer boot failures", () => {
  test("rejects with an actionable message for an unresolvable Model reference", async () => {
    await expect(
      createServer({
        port: 0,
        assistants: { ghost: { systemPrompt: "x", model: "openai/this-model-does-not-exist" } },
      }),
    ).rejects.toThrow(/unresolvable Model reference/);
  });
});
