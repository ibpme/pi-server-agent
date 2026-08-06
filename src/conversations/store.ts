import type { Message } from "@earendil-works/pi-ai";
import type { Principal } from "../types.ts";

/** The `(Principal, conversation_id)` pair every `ConversationStore` method is scoped by. */
export interface ConversationRef {
  principal: Principal;
  conversationId: string;
}

/**
 * Port over a Conversation's Transcript (CONTEXT.md), keyed by `(Principal, conversation_id)`.
 * Deliberately not pi-agent-core's `SessionStorage` — this server needs `load`/`append`/`delete`
 * over plain messages, not the ~20-method lane/branch/crash-recovery surface pi's own sessions
 * serve. `append` creates the Conversation on first use; there is no separate create call.
 *
 * Two implementations ship alongside this port — in-memory (`memory-store.ts`) and `bun:sqlite`
 * (`sqlite-store.ts`). A Postgres implementation would satisfy the same interface.
 */
export interface ConversationStore {
  /** `undefined` when the Conversation has never been created for this Principal. */
  load(ref: ConversationRef): Promise<Message[] | undefined>;
  /** Appends to the Transcript, creating the Conversation if this is its first use. */
  append(ref: ConversationRef, messages: Message[]): Promise<void>;
  /** Returns whether the Conversation existed before deletion. */
  delete(ref: ConversationRef): Promise<boolean>;
}
