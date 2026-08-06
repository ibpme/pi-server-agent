import type { Message } from "@earendil-works/pi-ai";
import type { ConversationRef, ConversationStore } from "./store.ts";

function keyFor(ref: ConversationRef): string {
  return JSON.stringify([ref.principal.id, ref.conversationId]);
}

/** In-memory ConversationStore — tests and ephemeral deployments. Lost on process exit. */
export function createMemoryConversationStore(): ConversationStore {
  const conversations = new Map<string, Message[]>();

  return {
    async load(ref) {
      const messages = conversations.get(keyFor(ref));
      return messages ? [...messages] : undefined;
    },
    async append(ref, messages) {
      const key = keyFor(ref);
      const existing = conversations.get(key) ?? [];
      conversations.set(key, [...existing, ...messages]);
    },
    async delete(ref) {
      return conversations.delete(keyFor(ref));
    },
  };
}
