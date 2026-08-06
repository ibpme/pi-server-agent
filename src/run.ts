import { Agent } from "@earendil-works/pi-agent-core";
import { uuidv7, type AssistantMessage, type AssistantMessageEvent, type Message, type MutableModels, type Usage } from "@earendil-works/pi-ai";
import type { ResolvedAssistant } from "./types.ts";
import { type ChatCompletion, type CompletionContext, formatSseDone, formatSseLine, sumUsage, toChatCompletion, toChatCompletionChunk } from "./openai/completions.ts";

function newCompletionContext(assistant: ResolvedAssistant): CompletionContext {
  return { id: `chatcmpl-${uuidv7()}`, created: Math.floor(Date.now() / 1000), assistantName: assistant.name };
}

/**
 * The Agent wraps pi-ai's terminal `done`/`error` wire events straight into its own
 * `message_end` — unlike every other delta, they never pass through `message_update` and so
 * never reach an AssistantMessageEvent-shaped listener. Reconstruct one from the final message.
 */
function finalEventFor(message: AssistantMessage): AssistantMessageEvent {
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    return { type: "error", reason: message.stopReason, error: message };
  }
  return { type: "done", reason: message.stopReason === "pending" ? "stop" : message.stopReason, message };
}

/** Zero Tools ship in this milestone: `tools: []` and `convertToLlm` is the identity — every
 * AgentMessage this server produces already is a plain pi Message. */
function buildAgent(assistant: ResolvedAssistant, models: MutableModels): Agent {
  return new Agent({
    streamFn: (model, context, options) => models.streamSimple(model, context, options),
    convertToLlm: (messages) => messages as Message[],
    initialState: {
      systemPrompt: assistant.systemPrompt,
      model: assistant.model,
      thinkingLevel: assistant.thinkingLevel,
      tools: [],
    },
  });
}

/** Non-streaming (`stream: false`) Run: drives the Agent to completion and returns one body. */
export async function completeChatCompletion(assistant: ResolvedAssistant, models: MutableModels, messages: Message[]): Promise<ChatCompletion> {
  const agent = buildAgent(assistant, models);
  let finalMessage: AssistantMessage | undefined;
  const usages: Usage[] = [];

  const unsubscribe = agent.subscribe((event) => {
    if (event.type === "turn_end" && event.message.role === "assistant") {
      usages.push(event.message.usage);
    }
    if (event.type === "agent_end") {
      // The run's own generated response is always last: prompt echoes are emitted up front,
      // before the live turn starts, and zero Tools means nothing is appended after it.
      const last = event.messages.at(-1);
      if (last?.role === "assistant") {
        finalMessage = last;
      }
    }
  });

  try {
    await agent.prompt(messages);
  } finally {
    unsubscribe();
  }

  if (!finalMessage) {
    throw new Error("Run completed without producing an assistant message");
  }
  return toChatCompletion(finalMessage, newCompletionContext(assistant), sumUsage(usages));
}

/** Streaming (`stream: true`) Run: an SSE body that terminates with `data: [DONE]`. */
export function streamChatCompletion(assistant: ResolvedAssistant, models: MutableModels, messages: Message[]): ReadableStream<Uint8Array> {
  const ctx = newCompletionContext(assistant);
  const encoder = new TextEncoder();
  let closed = false;

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const safeEnqueue = (text: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          closed = true;
        }
      };

      const agent = buildAgent(assistant, models);
      const emitSse = (event: AssistantMessageEvent) => {
        const sse = toChatCompletionChunk(event, ctx);
        if (!sse) return;
        safeEnqueue(formatSseLine(sse.type === "chunk" ? sse.chunk : sse.envelope));
      };

      // `agent.prompt(messages)` re-emits every input message as a message_start/message_end
      // pair before the live turn starts (see agentLoop's per-prompt echo). Skip exactly that
      // many message_end events so only the freshly generated response reaches the mapper below.
      let echoesRemaining = messages.length;
      let roleSent = false;
      const unsubscribe = agent.subscribe((event) => {
        if (event.type === "message_end" && echoesRemaining > 0) {
          echoesRemaining--;
          return;
        }
        if (event.type === "message_update") {
          if (!roleSent) {
            // Agent collapses pi-ai's wire "start" event into its own `message_start`, which
            // carries no AssistantMessageEvent — synthesize one so the role-only first chunk
            // (ADR-referenced risk: role must land on chunk one) goes through the same mapper.
            emitSse({ type: "start", partial: event.message as AssistantMessage });
            roleSent = true;
          }
          emitSse(event.assistantMessageEvent);
          return;
        }
        if (event.type === "message_end") {
          const message = event.message as AssistantMessage;
          if (!roleSent) {
            // The run failed before any partial update ever streamed (e.g. handleRunFailure) —
            // still announce the role once so the finish/error chunk isn't the first chunk sent.
            emitSse({ type: "start", partial: message });
            roleSent = true;
          }
          emitSse(finalEventFor(message));
        }
      });

      try {
        await agent.prompt(messages);
      } finally {
        unsubscribe();
        safeEnqueue(formatSseDone());
        if (!closed) {
          controller.close();
          closed = true;
        }
      }
    },
    cancel() {
      closed = true;
    },
  });
}
