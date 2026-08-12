import { Agent, convertToLlm as convertAgentMessagesToLlm } from "@earendil-works/pi-agent-core";
import { uuidv7, type AssistantMessage, type AssistantMessageEvent, type Message, type MutableModels, type ToolCall, type Usage } from "@earendil-works/pi-ai";
import { applyContextStrategy } from "./context/strategy.ts";
import { clientExecutedToolNames, clientToolCallsIn } from "./tools/client.ts";
import { applyToolSafety } from "./tools/safety.ts";
import type { ResolvedAssistant } from "./types.ts";
import {
  activityChunk,
  type ChatCompletion,
  type CompletionContext,
  finishChunk,
  formatSseDone,
  formatSseLine,
  type SseEvent,
  sumUsage,
  toChatCompletion,
  toChatCompletionChunk,
  toolCallsChunk,
} from "./openai/completions.ts";
import { ContextLimitError, toErrorEnvelope } from "./openai/errors.ts";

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

/** `convertToLlm` is pi-agent-core's own converter, not the identity: every AgentMessage this
 * server produces on its own (including tool result turns, since Tools execute server-side)
 * already is a plain pi Message, but a `"compact"` Context strategy (issue #5) can insert a
 * `compactionSummary` AgentMessage into the live transcript, which needs pi's own wrapping into
 * a real user-role Message before it can go out over the wire. Tools are wrapped fresh per Run
 * so the concurrency cap in `applyToolSafety` bounds one Run's parallel tool batch rather than
 * every Run the server ever drives. `transcript` seeds the Agent's initial state — the loaded
 * Conversation Transcript for a persisted request, empty for an Ephemeral one — and is never
 * echoed back (only `prompt()` input is echoed), unlike `messages` passed to `agent.prompt`. */
function buildAgent(assistant: ResolvedAssistant, models: MutableModels, transcript: Message[]): Agent {
  return new Agent({
    streamFn: (model, context, options) => models.streamSimple(model, context, options),
    convertToLlm: convertAgentMessagesToLlm,
    initialState: {
      systemPrompt: assistant.systemPrompt,
      model: assistant.model,
      thinkingLevel: assistant.thinkingLevel,
      tools: applyToolSafety(assistant.tools, assistant.toolSafety),
      messages: transcript,
    },
  });
}

/**
 * Stops the Run on the turn that issues a client-executed Tool call (ADR-0006), and reports
 * which calls the caller now owes a result for.
 *
 * Composed onto whatever `shouldStopAfterTurn` is already installed rather than replacing it:
 * `applyContextStrategy` assigns this same hook for the `"error"` and `"compact"` strategies,
 * and its `afterRun` depends on the overflow figure that hook records as a side effect. So the
 * existing hook is always invoked, and always first — its answer is OR-ed with ours, never
 * short-circuited past.
 *
 * The check reads the assistant message's own tool calls rather than the placeholder results in
 * `context.toolResults`, so a mixed batch stops on its client-executed calls no matter what the
 * server-executed ones in the same batch returned — pi-agent-core's per-result `terminate` flag
 * only fires when *every* result in a batch agrees, which is the opposite of what we need.
 */
function wireClientToolStop(agent: Agent, clientToolNames: ReadonlySet<string>): () => ToolCall[] {
  let pending: ToolCall[] = [];
  if (clientToolNames.size === 0) return () => pending;

  const contextStop = agent.shouldStopAfterTurn;
  agent.shouldStopAfterTurn = async (context, signal) => {
    const stopForContext = (await contextStop?.(context, signal)) ?? false;
    const calls = clientToolCallsIn(context.message, clientToolNames);
    if (calls.length > 0) pending = calls;
    return stopForContext || calls.length > 0;
  };
  return () => pending;
}

/**
 * Drops the placeholder results a client-executed Tool's no-op `execute` produced, so the
 * Transcript keeps the assistant `toolUse` message with the call still open — exactly the
 * tracked-pending state ADR-0003's ADR-0006 note carves out. The caller's real result arrives on
 * a follow-up request and is persisted then; the placeholder must never reach the model, or it
 * would answer the question with "awaiting a result from the client".
 *
 * Server-executed results in the same batch are real work and stay.
 */
function withoutClientToolPlaceholders(messages: readonly Message[], clientToolNames: ReadonlySet<string>): Message[] {
  if (clientToolNames.size === 0) return [...messages];
  return messages.filter((message) => !(message.role === "toolResult" && clientToolNames.has(message.toolName)));
}

/** The Run's own generated answer: the last assistant message once placeholders are stripped.
 * Not simply `.at(-1)` — a mixed batch leaves real server-executed tool results behind it. */
function lastAssistantMessage(messages: readonly Message[]): AssistantMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role === "assistant") return message;
  }
  return undefined;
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

/**
 * Tool results appended to the seeded `transcript` before a Run starts, and included in
 * `RunResult.newMessages` so the caller persists them: either the client's answer to a pending
 * client-executed Tool call (ADR-0006), or the synthetic abandoned results written when a caller
 * sends a fresh user turn instead of answering (`toAbandonedToolResults`).
 *
 * When `messages` is empty, these results *are* the whole input and the Run is driven by
 * `agent.continue()` instead of `agent.prompt()` — pi-agent-core's resumption primitive, whose
 * contract is that the transcript's last message is a user or tool-result message.
 */
export type ResumeResults = Message[];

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
  resumeResults: ResumeResults = [],
): Promise<RunResult> {
  const clientToolNames = clientExecutedToolNames(assistant.tools);
  const agent = buildAgent(assistant, models, resumeResults.length > 0 ? [...transcript, ...resumeResults] : transcript);
  wireRunControl(agent, runControl);
  const contextRuntime = applyContextStrategy(agent, assistant, models);
  const pendingToolCalls = wireClientToolStop(agent, clientToolNames);
  let finalMessage: AssistantMessage | undefined;
  // Accumulated across every `agent_end`, not just the last: a `"compact"` Context strategy
  // (issue #5) can drive additional `agent.continue()` calls mid-Run, each of which reports
  // only the messages *that* continuation produced (`ShouldStopAfterTurnContext.newMessages`),
  // not the full transcript. Persistence needs the full uncompacted trace — compaction only
  // ever shrinks the Agent's own live working set, never what gets appended to the Transcript.
  const newMessages: Message[] = [...resumeResults];
  const usages: Usage[] = [];

  const unsubscribe = agent.subscribe((event) => {
    if (event.type === "turn_end" && event.message.role === "assistant") {
      usages.push(event.message.usage);
    }
    if (event.type === "agent_end") {
      const produced = withoutClientToolPlaceholders(event.messages as Message[], clientToolNames);
      newMessages.push(...produced);
      finalMessage = lastAssistantMessage(produced) ?? finalMessage;
    }
  });

  try {
    // An empty `messages` means the input is `resumeResults`, already seeded onto the transcript
    // — `continue()` is the only way to drive a Run from a trailing tool result.
    await (messages.length > 0 ? agent.prompt(messages) : agent.continue());
    // Skipped when the Run stopped for a client-executed Tool call: the Run is not over, it is
    // waiting on the caller. `"compact"`'s `afterRun` would otherwise `agent.continue()` straight
    // past the stop (the transcript tail is a placeholder tool result, so `canContinue` says
    // yes), sending the placeholder to the model. The next Run re-detects any overflow anyway.
    if (pendingToolCalls().length === 0) {
      usages.push(...(await contextRuntime.afterRun()));
    }
  } finally {
    unsubscribe();
    runControl?.onSettled?.();
  }

  if (!finalMessage) {
    throw new Error("Run completed without producing an assistant message");
  }
  return {
    completion: toChatCompletion(finalMessage, newCompletionContext(assistant), sumUsage(usages), pendingToolCalls()),
    newMessages,
  };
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
  resumeResults: ResumeResults = [],
): ReadableStream<Uint8Array> {
  const ctx = newCompletionContext(assistant);
  const encoder = new TextEncoder();
  const clientToolNames = clientExecutedToolNames(assistant.tools);
  let closed = false;
  // Accumulated across every `agent_end` — see the same note in `completeChatCompletion`: a
  // `"compact"` Context strategy can drive extra `agent.continue()` calls mid-Run, each
  // reporting only its own delta.
  const newMessages: Message[] = [...resumeResults];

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

      const agent = buildAgent(assistant, models, resumeResults.length > 0 ? [...transcript, ...resumeResults] : transcript);
      wireRunControl(agent, runControl);
      const sendSse = (sse: SseEvent | null) => {
        if (!sse) return;
        safeEnqueue(formatSseLine(sse.type === "chunk" ? sse.chunk : sse.envelope));
      };
      const emitSse = (event: AssistantMessageEvent) => sendSse(toChatCompletionChunk(event, ctx));

      // `agent.prompt(messages)` re-emits every input message as a message_start/message_end
      // pair before the live turn starts (see agentLoop's per-prompt echo). Skip exactly that
      // many message_end events so only the freshly generated response reaches the mapper below.
      // A resume Run (`messages` empty, driven by `continue()`) echoes nothing, so it skips none.
      let echoesRemaining = messages.length;
      let roleSent = false;
      const contextRuntime = applyContextStrategy(agent, assistant, models, (activity) => sendSse(activityChunk(ctx, activity)));
      const pendingToolCalls = wireClientToolStop(agent, clientToolNames);
      const unsubscribe = agent.subscribe((event) => {
        if (event.type === "agent_end") {
          newMessages.push(...withoutClientToolPlaceholders(event.messages as Message[], clientToolNames));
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
            // Tools are server-owned (issue #2): the loop keeps running past this turn, so a
            // server-executed batch is never the Run's terminal message, and its caller is never
            // asked to execute anything. The one exception — a client-executed Tool call
            // (ADR-0006) — is *not* emitted here: this event fires before the batch has even
            // run, so a mixed batch's server-side Activity would stream in after the finish
            // chunk. It goes out once the Run has settled instead, below.
            return;
          }
          emitSse(finalEventFor(message));
          return;
        }
        if (event.type === "tool_execution_start" || event.type === "tool_execution_update" || event.type === "tool_execution_end") {
          // The Activity channel reports server-executed tool traffic (CONTEXT.md: Activity). A
          // client-executed Tool's no-op `execute` still fires these events, but reporting a
          // placeholder result the caller is itself about to compute would be pure noise — the
          // call reaches it as a real `tool_calls` delta instead.
          if (clientToolNames.has(event.toolName)) return;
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
        // Empty `messages` means this is a resume Run driven from `resumeResults` — see the
        // same note in `completeChatCompletion`.
        await (messages.length > 0 ? agent.prompt(messages) : agent.continue());
        const pending = pendingToolCalls();
        // Skipped while a client-executed Tool call is outstanding, for the reason spelled out
        // in `completeChatCompletion`: `"compact"`'s `afterRun` would continue straight past the
        // stop and feed the model a placeholder result.
        if (pending.length === 0) {
          // Discarded: streaming has no wire concept of a Run-level usage total to fold this
          // into (a pre-existing gap — see `ContextStrategyRuntime.afterRun`'s doc comment).
          // Compaction cost is still observable, just per-event via `compaction_end.usage`.
          await contextRuntime.afterRun();
        } else {
          // The Run stopped to hand these calls to the caller (ADR-0006). Emitted only now, once
          // every server-executed tool in the same batch has already streamed its Activity, so
          // `finish_reason` still lands on the final chunk of the stream.
          if (!roleSent) {
            emitSse({ type: "start", partial: { role: "assistant" } as AssistantMessage });
            roleSent = true;
          }
          sendSse(toolCallsChunk(ctx, pending));
          sendSse(finishChunk(ctx, "tool_calls"));
        }
      } catch (error) {
        if (!(error instanceof ContextLimitError)) throw error;
        // Headers are already sent for a streaming Run — a rejected-by-policy Context strategy
        // (issue #5) surfaces the same way a genuine provider error does: an SSE error chunk,
        // not an HTTP-level failure. Known gap, same flavour as the parallel-tool-batch one
        // documented on `RunControl`: `shouldStopAfterTurn` (and so this catch) only runs after
        // `message_end`/`turn_end` for the offending turn have already gone out. If that turn
        // was itself the Run's natural final answer (stopReason "stop", not "toolUse"), its
        // finish chunk is already on the wire by the time this fires, and the client sees both
        // a normal finish and this error chunk. The common case — overflow detected mid-loop, on
        // a toolUse turn — never emits a finish chunk here, so this only doubles up on the rare
        // turn that is simultaneously final and over budget.
        if (!roleSent) {
          emitSse({ type: "start", partial: { role: "assistant" } as AssistantMessage });
          roleSent = true;
        }
        sendSse({ type: "error", envelope: toErrorEnvelope(error).envelope });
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
