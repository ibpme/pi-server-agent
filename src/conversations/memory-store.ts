import type { Message } from "@earendil-works/pi-ai";
import type { Principal } from "../types.ts";
import type { ConversationStore } from "./store.ts";

function keyFor(principal: Principal, conversationId: string): string {
  return JSON.stringify([principal.id, conversationId]);
}

/** In-memory ConversationStore — tests and ephemeral deployments. Lost on process exit. */
export function createMemoryConversationStore(): ConversationStore {
  const conversations = new Map<string, Message[]>();

  return {
    async load(principal, conversationId) {
      const messages = conversations.get(keyFor(principal, conversationId));
      return messages ? [...messages] : undefined;
    },
    async append(principal, conversationId, messages) {
      const key = keyFor(principal, conversationId);
      const existing = conversations.get(key) ?? [];
      conversations.set(key, [...existing, ...messages]);
    },
    async delete(principal, conversationId) {
      return conversations.delete(keyFor(principal, conversationId));
    },
  };
}
