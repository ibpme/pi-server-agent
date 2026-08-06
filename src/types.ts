import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import type { AgentTool, ThinkingLevel } from "@earendil-works/pi-agent-core";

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
}

/** Assistant roster, keyed by the name callers select via the OpenAI `model` field. */
export type AssistantsConfig = Record<string, AssistantConfig>;

export interface CreateServerOptions {
  assistants: AssistantsConfig;
  /** Custom OpenAI-compatible endpoints (Ollama, vLLM, LM Studio, ...). */
  providers?: Provider[];
  /** Passed straight through to `Bun.serve`. Defaults to Bun's own port resolution (`PORT` env, then 3000). */
  port?: number;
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
}
