import {
  compact,
  createCompactionSummaryMessage,
  DEFAULT_COMPACTION_SETTINGS,
  estimateContextTokens,
  findCutPoint,
  prepareCompaction,
  shouldCompact,
  type Agent,
  type AgentMessage,
  type CompactionSettings,
  type Entry,
} from "@earendil-works/pi-agent-core";
import type { Api, Model, MutableModels, Usage } from "@earendil-works/pi-ai";
import type { CompactionActivity } from "../openai/completions.ts";
import { ContextLimitError } from "../openai/errors.ts";
import type { ResolvedAssistant } from "../types.ts";

/**
 * `prepareCompaction`/`findCutPoint` operate on pi's own tree-shaped `Entry[]`, one per session
 * lane. This server's Transcript is a flat array — a degenerate one-branch tree — so build a
 * synthetic linear chain rather than pulling in a real `Session`.
 */
function toEntries(messages: readonly AgentMessage[]): Entry[] {
  let parentId: string | null = null;
  return messages.map((message, index) => {
    const id = `m${index}`;
    const entry: Entry = {
      type: "message",
      id,
      seq: index,
      parentId,
      timestamp: (message as { timestamp?: number }).timestamp ?? Date.now(),
      message,
    };
    parentId = id;
    return entry;
  });
}

function overflowTokens(messages: readonly AgentMessage[], model: Model<Api>, settings: CompactionSettings): number | undefined {
  const { tokens } = estimateContextTokens(messages as AgentMessage[]);
  return shouldCompact(tokens, model.contextWindow, settings) ? tokens : undefined;
}

/** Whether `agent.continue()` may resume from the current transcript tail (its own contract). */
function canContinue(messages: readonly AgentMessage[]): boolean {
  const last = messages.at(-1);
  return last?.role === "user" || last?.role === "toolResult";
}

export interface ContextStrategyRuntime {
  /**
   * Call once `agent.prompt()` has settled. Performs the strategy's follow-up: throws
   * `ContextLimitError` for `"error"`; runs pi's compaction primitives and resumes the Run via
   * `agent.continue()` for `"compact"` (looping until the transcript is back under budget); a
   * no-op for `"truncate"`, whose work already happened proactively in `transformContext`.
   * Returns Usage from any LLM calls the strategy itself made (e.g. summarisation). Only
   * `completeChatCompletion` folds this into the Run's aggregated `pi_usage` today —
   * `streamChatCompletion` has no wire concept of a Run-level usage total at all yet (a
   * pre-existing gap, not introduced by Context strategies), so a streaming caller only sees
   * compaction cost via `compaction_end`'s own `usage` field on the Activity channel.
   */
  afterRun(): Promise<Usage[]>;
}

/**
 * Wires an Assistant's declared Context strategy onto a freshly built Agent, before its first
 * `prompt()` call. `onActivity`, when given, surfaces compaction runs on the Activity channel
 * (streaming only — non-streaming completions have no side channel to carry it on, same as tool
 * Activity today).
 */
export function applyContextStrategy(
  agent: Agent,
  assistant: ResolvedAssistant,
  models: MutableModels,
  onActivity?: (activity: CompactionActivity) => void,
): ContextStrategyRuntime {
  const settings = DEFAULT_COMPACTION_SETTINGS;

  if (assistant.contextStrategy === "truncate") {
    agent.transformContext = async (messages) => {
      const tokens = overflowTokens(messages, assistant.model, settings);
      if (tokens === undefined) return messages;
      const entries = toEntries(messages);
      const cutPoint = findCutPoint(entries, 0, entries.length, settings.keepRecentTokens);
      const dropEnd = cutPoint.isSplitTurn ? cutPoint.turnStartIndex : cutPoint.firstKeptEntryIndex;
      return messages.slice(dropEnd);
    };
    return { afterRun: async () => [] };
  }

  // "error" and "compact" both need to know, after each turn, whether the Transcript is over
  // budget — they just react to it differently once the loop has stopped.
  let overflow: number | undefined;
  agent.shouldStopAfterTurn = (context) => {
    const tokens = overflowTokens(context.context.messages, assistant.model, settings);
    if (tokens === undefined) return false;
    overflow = tokens;
    return true;
  };

  if (assistant.contextStrategy === "error") {
    return {
      afterRun: async () => {
        if (overflow !== undefined) {
          throw new ContextLimitError(overflow, assistant.model.contextWindow);
        }
        return [];
      },
    };
  }

  // "compact"
  return {
    afterRun: async () => {
      const usages: Usage[] = [];
      while (overflow !== undefined) {
        const tokensBefore = overflow;
        overflow = undefined;
        // `agent.continue()`'s own contract (last message must be user/tool-result) also tells
        // us whether the Run has anything left to continue into. Its answer is unaffected by
        // compaction: compaction only ever prepends a summary and drops older history, the
        // retained tail always ends on the same message the live transcript already ended on.
        // If there is nothing to continue into, compacting now would summarise history that no
        // further LLM call in this Run will ever see — a wasted call, since compaction never
        // touches the persisted Transcript (only this Run's live working set).
        if (!canContinue(agent.state.messages)) break;

        onActivity?.({ type: "compaction_start", tokensBefore });
        const entries = toEntries(agent.state.messages);
        const prepared = prepareCompaction(entries, settings);
        if (!prepared.ok) throw new Error(`Context compaction failed: ${prepared.error.message}`);
        if (!prepared.value) break; // nothing left to compact (e.g. the tail is already a compaction summary)

        const result = await compact(prepared.value, models, assistant.model);
        if (!result.ok) throw new Error(`Context compaction failed: ${result.error.message}`);
        const { summary, tokensBefore: actualTokensBefore, usage, retainedTail } = result.value;

        agent.state.messages = [createCompactionSummaryMessage(summary, actualTokensBefore, Date.now()), ...retainedTail];
        if (usage) usages.push(usage);
        onActivity?.({ type: "compaction_end", tokensBefore: actualTokensBefore, usage });

        await agent.continue();
      }
      return usages;
    },
  };
}
