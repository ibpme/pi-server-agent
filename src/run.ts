import { Agent } from "@earendil-works/pi-agent-core";
import { uuidv7, type AssistantMessage, type AssistantMessageEvent, type Message, type MutableModels, type Usage } from "@earendil-works/pi-ai";
import { applyToolSafety } from "./tools/safety.ts";
import type { ResolvedAssistant } from "./types.ts";
import {
  activityChunk,
  type ChatCompletion,
  type CompletionContext,
  formatSseDone,
  formatSseLine,
  type SseEvent,
  sumUsage,
  toChatCompletion,
  toChatCompletionChunk,
} from "./openai/completions.ts";

function newCompletionContext(assistant: ResolvedAssistant): CompletionContext {
  return { id: `chatcmpl-${uuidv7()}`, created: Math.floor(Date.now() / 1000), assistantName: assistant.name };
}

/**
 * The caller's hooks into a Run's Agent instance (issue #4: live-run registry, Cancellation).
 * `onAgentReady` fires synchronously once the Agent exists, before it starts prompting — the
 * caller's one chance to register it (e.g. in a `LiveRunRegistry`) before the Run can be
 * observed from outside. `onSettled` fires once the Run has fully finished, in the same
 * `finally` block that tears down the event subscription — the caller's cue to deregister.
 * `signal`, when given, aborts the Run (`agent.abort()`) on `abort` — wired from `req.signal` so
 * a client disconnect cancels the Run without a separate `/cancel` call.
 *
 * ADR-0003 validity (every unresolved tool call gets a synthetic error result) is upheld by
 * pi-agent-core's own agent-loop, not by this server — confirmed for the sequential and
 * single-call cases this milestone's tests exercise. A known gap: `pi-agent-core`'s parallel
 * tool-batch dispatcher can drop a *not-yet-started* call from a multi-call batch entirely (no
 * result at all, not even a synthetic one) if abort lands between two calls' dispatch, rather
 * than during one already in flight — a vendored-dependency limitation, not something this
 * server's wiring can fix from the outside.
 */
export interface RunControl {
  signal?: AbortSignal;
  onAgentReady?: (agent: Agent) => void;
  onSettled?: () => void;
}

function wireRunControl(agent: Agent, runControl: RunControl | undefined): void {
  const signal = runControl?.signal;
  if (signal) {
    if (signal.aborted) {
      // `addEventListener("abort", ...)` alone would silently miss this: a signal that fired
      // before the Agent even existed never fires its "abort" event again for a listener added
      // afterward, and `agent.abort()` is itself a no-op until `agent.prompt()` has started (no
      // active run to abort yet). Queue the call instead — `prompt()` is invoked synchronously
      // right after this function returns, and sets up its active run synchronously too (before
      // its own first internal `await`), so by the time this microtask runs, there is a run to
      // abort.
      queueMicrotask(() => agent.abort());
    } else {
      signal.addEventListener("abort", () => agent.abort());
    }
  }
  runControl?.onAgentReady?.(agent);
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

/** `convertToLlm` is the identity — every AgentMessage this server produces (including tool
 * result turns, since Tools execute server-side) already is a plain pi Message. Tools are
 * wrapped fresh per Run so the concurrency cap in `applyToolSafety` bounds one Run's parallel
 * tool batch rather than every Run the server ever drives. `transcript` seeds the Agent's
 * initial state — the loaded Conversation Transcript for a persisted request, empty for an
 * Ephemeral one — and is never echoed back (only `prompt()` input is echoed), unlike `messages`
 * passed to `agent.prompt`. */
function buildAgent(assistant: ResolvedAssistant, models: MutableModels, transcript: Message[]): Agent {
  return new Agent({
    streamFn: (model, context, options) => models.streamSimple(model, context, options),
    convertToLlm: (messages) => messages as Message[],
    initialState: {
      systemPrompt: assistant.systemPrompt,
      model: assistant.model,
      thinkingLevel: assistant.thinkingLevel,
      tools: applyToolSafety(assistant.tools, assistant.toolSafety),
      messages: transcript,
    },
  });
}

export interface RunResult {
  completion: ChatCompletion;
  /**
   * Every message this Run produced — the prompt turn plus any hidden tool traffic and the
   * final assistant message — but not `transcript`. Callers persist this straight onto the
   * Transcript (ADR-0003: only the trailing turn is appended, the loaded transcript is not
   * rewritten).
   */
  newMessages: Message[];
}

/** Non-streaming (`stream: false`) Run: drives the Agent to completion and returns one body.
 * `transcript` seeds prior Transcript context (empty for Ephemeral requests); `messages` is the
 * actual prompt — the full caller array for Ephemeral requests, just the trailing user turn for
 * persisted Conversations (ADR-0003). */
export async function completeChatCompletion(
  assistant: ResolvedAssistant,
  models: MutableModels,
  messages: Message[],
  transcript: Message[] = [],
  runControl?: RunControl,
): Promise<RunResult> {
  const agent = buildAgent(assistant, models, transcript);
  wireRunControl(agent, runControl);
  let finalMessage: AssistantMessage | undefined;
  let newMessages: Message[] = [];
  const usages: Usage[] = [];

  const unsubscribe = agent.subscribe((event) => {
    if (event.type === "turn_end" && event.message.role === "assistant") {
      usages.push(event.message.usage);
    }
    if (event.type === "agent_end") {
      newMessages = event.messages as Message[];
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
    runControl?.onSettled?.();
  }

  if (!finalMessage) {
    throw new Error("Run completed without producing an assistant message");
  }
  return { completion: toChatCompletion(finalMessage, newCompletionContext(assistant), sumUsage(usages)), newMessages };
}

/** Streaming (`stream: true`) Run: an SSE body that terminates with `data: [DONE]`. `transcript`
 * seeds prior Transcript context (empty for Ephemeral requests); `messages` is the actual
 * prompt — see `completeChatCompletion` for the same split. `onComplete`, if given, is awaited
 * with every message this Run produced (ADR-0003) after `agent_end` but before `[DONE]` is sent
 * — the caller's chance to persist onto the Transcript before the client sees the stream close.
 * A rejection is logged and swallowed so a persistence failure never breaks the response. */
export function streamChatCompletion(
  assistant: ResolvedAssistant,
  models: MutableModels,
  messages: Message[],
  transcript: Message[] = [],
  onComplete?: (newMessages: Message[]) => void | Promise<void>,
  runControl?: RunControl,
): ReadableStream<Uint8Array> {
  const ctx = newCompletionContext(assistant);
  const encoder = new TextEncoder();
  let closed = false;
  let newMessages: Message[] = [];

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

      const agent = buildAgent(assistant, models, transcript);
      wireRunControl(agent, runControl);
      const sendSse = (sse: SseEvent | null) => {
        if (!sse) return;
        safeEnqueue(formatSseLine(sse.type === "chunk" ? sse.chunk : sse.envelope));
      };
      const emitSse = (event: AssistantMessageEvent) => sendSse(toChatCompletionChunk(event, ctx));

      // `agent.prompt(messages)` re-emits every input message as a message_start/message_end
      // pair before the live turn starts (see agentLoop's per-prompt echo). Skip exactly that
      // many message_end events so only the freshly generated response reaches the mapper below.
      let echoesRemaining = messages.length;
      let roleSent = false;
      const unsubscribe = agent.subscribe((event) => {
        if (event.type === "agent_end") {
          newMessages = event.messages as Message[];
        }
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
          const message = event.message;
          if (message.role !== "assistant") {
            // Tool result turns are hidden tool traffic (CONTEXT.md: Transcript), never
            // delta.content — their Activity was already reported via tool_execution_end.
            return;
          }
          if (!roleSent) {
            // The run failed before any partial update ever streamed (e.g. handleRunFailure) —
            // still announce the role once so the finish/error chunk isn't the first chunk sent.
            emitSse({ type: "start", partial: message });
            roleSent = true;
          }
          if (message.stopReason === "toolUse") {
            // Tools are server-owned (issue #2): the loop keeps running past this turn, so it
            // is never the Run's terminal message. Callers must never see finish_reason
            // "tool_calls" — they are never asked to execute anything.
            return;
          }
          emitSse(finalEventFor(message));
          return;
        }
        if (event.type === "tool_execution_start") {
          sendSse(activityChunk(ctx, { type: "tool_start", toolCallId: event.toolCallId, toolName: event.toolName, args: event.args }));
          return;
        }
        if (event.type === "tool_execution_update") {
          sendSse(activityChunk(ctx, { type: "tool_update", toolCallId: event.toolCallId, toolName: event.toolName, partialResult: event.partialResult }));
          return;
        }
        if (event.type === "tool_execution_end") {
          sendSse(activityChunk(ctx, { type: "tool_end", toolCallId: event.toolCallId, toolName: event.toolName, result: event.result, isError: event.isError }));
        }
      });

      try {
        await agent.prompt(messages);
      } finally {
        unsubscribe();
        try {
          await onComplete?.(newMessages);
        } catch (error) {
          console.error("Failed to persist Conversation Transcript:", error);
        }
        runControl?.onSettled?.();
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
