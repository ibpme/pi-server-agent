import type { Agent } from "@earendil-works/pi-agent-core";
import type { ConversationRef } from "./conversations/store.ts";
import { RunInProgressError } from "./openai/errors.ts";

function keyFor(ref: ConversationRef): string {
  return JSON.stringify([ref.principal.id, ref.conversationId]);
}

/**
 * Tracks the live Agent instance driving a Conversation's active Run (issue #4: Live-run
 * registry). Only ever holds entries for Conversations with a Run in flight — an agent is
 * hydrated fresh from the Transcript at Run start and discarded when the Run settles, so there
 * is no idle-agent memory and no eviction policy to get wrong.
 *
 * `reserve` claims the single-Run slot synchronously, before any `await` — the request handler
 * has not yet built the Agent (that needs the loaded Transcript) but must still close the race
 * window between two concurrent requests for the same Conversation. `resolve` attaches the real
 * Agent once it exists; `release` always follows, however the Run ends.
 */
export interface LiveRunRegistry {
  /** Claims the slot for a Conversation's next Run. Throws if a Run is already active or reserved. */
  reserve(ref: ConversationRef): void;
  /** Attaches the live Agent to a reservation made by `reserve`. */
  resolve(ref: ConversationRef, agent: Agent): void;
  /** Releases the slot. Call once the Run settles, regardless of outcome. */
  release(ref: ConversationRef): void;
  /** The live Agent for an active Run, if any — `undefined` for an unreserved or not-yet-resolved slot. */
  get(ref: ConversationRef): Agent | undefined;
}

export function createLiveRunRegistry(): LiveRunRegistry {
  const runs = new Map<string, Agent | undefined>();

  return {
    reserve(ref) {
      const key = keyFor(ref);
      if (runs.has(key)) {
        throw new RunInProgressError(ref.conversationId);
      }
      runs.set(key, undefined);
    },
    resolve(ref, agent) {
      runs.set(keyFor(ref), agent);
    },
    release(ref) {
      runs.delete(keyFor(ref));
    },
    get(ref) {
      return runs.get(keyFor(ref));
    },
  };
}
