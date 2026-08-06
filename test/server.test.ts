import { afterEach, describe, expect, test } from "bun:test";
import type { Server } from "bun";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createServer } from "../src/server.ts";
import type { OpenAIErrorEnvelope } from "../src/openai/errors.ts";
import type { ChatCompletion } from "../src/openai/completions.ts";

let server: Server<undefined> | undefined;

afterEach(() => {
  server?.stop(true);
  server = undefined;
});

async function startTestServer(overrides: { thinkingLevel?: "off" | "high" } = {}) {
  const faux = fauxProvider({ provider: "test-faux", api: "test-faux" });
  server = await createServer({
    port: 0,
    providers: [faux.provider],
    assistants: {
      "research-assistant": {
        systemPrompt: "You are a helpful research assistant.",
        model: "test-faux/faux-1",
        ...overrides,
      },
    },
  });
  return { server, faux };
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
