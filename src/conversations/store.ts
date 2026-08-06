import type { Message } from "@earendil-works/pi-ai";
import type { Principal } from "../types.ts";

/**
 * Port over a Conversation's Transcript (CONTEXT.md), keyed by `(Principal, conversation_id)`.
 * Deliberately not pi-agent-core's `SessionStorage` — this server needs `load`/`append`/`delete`
 * over plain messages, not the ~20-method lane/branch/crash-recovery surface pi's own sessions
 * serve. `append` creates the Conversation on first use; there is no separate create call.
 *
 * Two implementations ship alongside this port — in-memory (`memory-store.ts`) and `bun:sqlite`
 * (`sqlite-store.ts`, zero extra dependency). A Postgres implementation would satisfy this same
 * interface behind a `jsonb` or normalized-rows schema; nothing above this port would change.
 */
export interface ConversationStore {
  /** `undefined` when the Conversation has never been created for this Principal. */
  load(principal: Principal, conversationId: string): Promise<Message[] | undefined>;
  /** Appends to the Transcript, creating the Conversation if this is its first use. */
  append(principal: Principal, conversationId: string, messages: Message[]): Promise<void>;
  /** Returns whether the Conversation existed before deletion. */
  delete(principal: Principal, conversationId: string): Promise<boolean>;
}
