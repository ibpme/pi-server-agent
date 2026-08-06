import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

/** Policy for a single Assistant: system prompt, Model reference, and thinking level. */
export interface AssistantConfig {
  /** Server-owned system prompt. Never supplied or overridden by a caller. */
  systemPrompt: string;
  /** `provider-alias/model-id`, resolved at boot against the registered catalogue. */
  model: string;
  /** Default "off". Part of Policy, never chosen by a caller. */
  thinkingLevel?: ThinkingLevel;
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

/** An Assistant with its Model reference resolved against the boot-time catalogue. */
export interface ResolvedAssistant {
  name: string;
  systemPrompt: string;
  model: Model<Api>;
  thinkingLevel: ThinkingLevel;
}
