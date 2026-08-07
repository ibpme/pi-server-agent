import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import type { AgentTool, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ConversationStore } from "./conversations/store.ts";

/**
 * An Assistant's declared response to running out of context window (CONTEXT.md: Context
 * strategy). Part of Policy, never chosen by a caller.
 * - `"error"`: reject the Run with a typed `ContextLimitError`. No hidden LLM calls, no silent
 *   memory loss. The default.
 * - `"compact"`: summarise older history into the Transcript via pi's compaction primitives,
 *   keeping the Run alive across the window boundary.
 * - `"truncate"`: drop oldest whole turns before each LLM call, always retaining the system
 *   prompt and a recent token budget.
 */
export type ContextStrategy = "error" | "compact" | "truncate";

/** Policy for a single Assistant: system prompt, Model reference, thinking level, and Tools. */
export interface AssistantConfig {
  /** Server-owned system prompt. Never supplied or overridden by a caller. */
  systemPrompt: string;
  /** `provider-alias/model-id`, resolved at boot against the registered catalogue. */
  model: string;
  /** Default "off". Part of Policy, never chosen by a caller. */
  thinkingLevel?: ThinkingLevel;
  /**
   * Tools this Assistant owns. There is no central registry and no name-based grant — two
   * Assistants share a Tool by referencing the same value. Defaults to none.
   */
  tools?: AgentTool[];
  /** Per-tool execution timeout, composed onto the Run's abort signal. Default 30s. */
  toolTimeoutMs?: number;
  /** Byte cap on a tool result's text content, applied after execution. Default 50KB. */
  toolMaxOutputBytes?: number;
  /** Max tool calls from one assistant message allowed to execute concurrently. Default 4. */
  toolConcurrency?: number;
  /** Default "error" — the zero-magic path; summarisation and truncation are opt-in. */
  contextStrategy?: ContextStrategy;
}

/** Assistant roster, keyed by the name callers select via the OpenAI `model` field. */
export type AssistantsConfig = Record<string, AssistantConfig>;

/**
 * The identity a caller's API key resolves to, and the scope a Conversation belongs to
 * (CONTEXT.md: Principal). Two Principals using the same `conversation_id` address two
 * unrelated Conversations.
 */
export interface Principal {
  id: string;
}

/**
 * Resolves the Principal for a request that addresses a Conversation. Returns `null` when the
 * request carries no usable credential — the caller gets 401. Never invoked for Ephemeral
 * requests (no `conversation_id`), which need no Principal at all.
 */
export type Authenticator = (req: Request) => Principal | null | Promise<Principal | null>;

export interface CreateServerOptions {
  assistants: AssistantsConfig;
  /** Custom OpenAI-compatible endpoints (Ollama, vLLM, LM Studio, ...). */
  providers?: Provider[];
  /** Passed straight through to `Bun.serve`. Defaults to Bun's own port resolution (`PORT` env, then 3000). */
  port?: number;
  /**
   * Backs persisted Conversations. Defaults to an in-memory store (lost on process exit) —
   * pass `createSqliteConversationStore()` from `conversations/sqlite-store.ts` for durability.
   */
  conversationStore?: ConversationStore;
  /**
   * Resolves the Principal for requests that carry a `conversation_id`. Defaults to
   * `staticKeyAuthenticator()` (`auth/principal.ts`), reading `PI_SERVER_AGENT_API_KEYS` from
   * the environment.
   */
  authenticate?: Authenticator;
}

/** Execution safety knobs applied uniformly to every Tool an Assistant owns. */
export interface ToolSafetyOptions {
  timeoutMs: number;
  maxOutputBytes: number;
  concurrency: number;
}

/** An Assistant with its Model reference resolved against the boot-time catalogue. */
export interface ResolvedAssistant {
  name: string;
  systemPrompt: string;
  model: Model<Api>;
  thinkingLevel: ThinkingLevel;
  tools: AgentTool[];
  toolSafety: ToolSafetyOptions;
  contextStrategy: ContextStrategy;
}
