import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Message, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import type { Static, TSchema } from "typebox";

/**
 * Details carried on a client-executed Tool's placeholder result. The placeholder never reaches
 * the model and is never persisted (`run.ts` strips it before the Transcript is written) — it
 * exists only because `AgentTool.execute` is a required field in pi-agent-core, which has no
 * "declare a tool but don't run it here" mode of its own (ADR-0006).
 */
export interface ClientToolPlaceholderDetails {
  clientExecuted: true;
  toolCallId: string;
  args: unknown;
}

/** An `AgentTool` whose *execution* is deferred to the caller. Its schema stays server-owned. */
export type ClientExecutedTool<TParameters extends TSchema = TSchema> = AgentTool<TParameters, ClientToolPlaceholderDetails> & {
  readonly clientExecuted: true;
};

export interface ClientToolSpec<TParameters extends TSchema> {
  name: string;
  /** Human-readable label for UI display. Defaults to `name`. */
  label?: string;
  /** Model-visible description. Owned by Policy, exactly like a server-executed Tool's. */
  description: string;
  parameters: TParameters;
}

const PLACEHOLDER_TEXT = "This tool call is awaiting a result from the client.";

/**
 * Declares a client-executed Tool (CONTEXT.md): the Assistant's Policy owns the name, the
 * description and the TypeBox schema exactly as it does for any other Tool, but the side effect
 * happens on the caller's side — prompting the user, reading local device state, and so on.
 *
 * The Run still validates the model's arguments against `parameters` server-side, because the
 * agent loop validates before it calls `execute`; `execute` itself only returns a placeholder,
 * which is what lets `run.ts` detect the call, stop the Run, and hand the caller a real OpenAI
 * `finish_reason: "tool_calls"` response to answer. A caller can never introduce a Tool this
 * way — nothing in `src/openai/*` reads a `tools` field off the request body.
 */
export function toClientTool<TParameters extends TSchema>(spec: ClientToolSpec<TParameters>): ClientExecutedTool<TParameters> {
  return {
    name: spec.name,
    label: spec.label ?? spec.name,
    description: spec.description,
    parameters: spec.parameters,
    clientExecuted: true,
    execute: async (toolCallId: string, params: Static<TParameters>) => ({
      content: [{ type: "text", text: PLACEHOLDER_TEXT }],
      details: { clientExecuted: true, toolCallId, args: params },
    }),
  };
}

export function isClientExecutedTool(tool: AgentTool): boolean {
  return (tool as { clientExecuted?: unknown }).clientExecuted === true;
}

/**
 * The names an Assistant defers to the client. Derived from the Tool values themselves rather
 * than stored on `ResolvedAssistant`, so `applyToolSafety`'s wrappers (which spread the tool)
 * and any other decoration keep the marker without a parallel field to maintain.
 */
export function clientExecutedToolNames(tools: readonly AgentTool[]): ReadonlySet<string> {
  return new Set(tools.filter(isClientExecutedTool).map((tool) => tool.name));
}

/** The client-executed calls in one assistant turn — i.e. the calls this Run must stop for. */
export function clientToolCallsIn(message: AssistantMessage, clientToolNames: ReadonlySet<string>): ToolCall[] {
  if (clientToolNames.size === 0) return [];
  return message.content.filter((block): block is ToolCall => block.type === "toolCall" && clientToolNames.has(block.name));
}

/**
 * The tool calls a Transcript ends on with no matching result. Normally empty — ADR-0003 keeps
 * the Transcript provider-valid — but a Run stopped for a client-executed Tool deliberately
 * persists its assistant `toolUse` message with the call still open, awaiting a follow-up
 * request. Scans backwards from the tail so only the trailing turn is considered: anything
 * earlier was already resolved when its own Run ended.
 */
export function findUnresolvedToolCalls(messages: readonly Message[]): ToolCall[] {
  const resolved = new Set<string>();
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role === "toolResult") {
      resolved.add(message.toolCallId);
      continue;
    }
    if (message.role !== "assistant") return [];
    return message.content.filter((block): block is ToolCall => block.type === "toolCall" && !resolved.has(block.id));
  }
  return [];
}

/**
 * Synthetic error results for calls the caller walked away from — it sent a fresh user turn
 * instead of the tool result the pending call was waiting for. Same idiom ADR-0003 applies to
 * Cancellation, and for the same reason: leaving the call unanswered while appending a user turn
 * would brick the Conversation against providers that reject an unmatched `tool_use` block. The
 * abandonment stays legible to the model, so it can re-ask or carry on without the answer.
 */
export function toAbandonedToolResults(calls: readonly ToolCall[], timestamp: number = Date.now()): ToolResultMessage[] {
  return calls.map((call) => ({
    role: "toolResult",
    toolCallId: call.id,
    toolName: call.name,
    content: [{ type: "text", text: "The client never returned a result for this tool call; the caller moved on with a new message." }],
    isError: true,
    timestamp,
  }));
}
