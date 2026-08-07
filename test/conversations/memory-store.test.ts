import { describe, expect, test } from "bun:test";
import { createMemoryConversationStore } from "../../src/conversations/memory-store.ts";
import type { ConversationRef } from "../../src/conversations/store.ts";
import type { Message } from "@earendil-works/pi-ai";

const alice = { id: "alice" };
const bob = { id: "bob" };

function ref(principal: { id: string }, conversationId: string): ConversationRef {
  return { principal, conversationId };
}

function userMessage(content: string): Message {
  return { role: "user", content, timestamp: 0 };
}

describe("createMemoryConversationStore", () => {
  test("load returns undefined for a Conversation that was never created", async () => {
    const store = createMemoryConversationStore();
    expect(await store.load(ref(alice, "conv-1"))).toBeUndefined();
  });

  test("append creates the Conversation on first use", async () => {
    const store = createMemoryConversationStore();
    await store.append(ref(alice, "conv-1"), [userMessage("hi")]);
    expect(await store.load(ref(alice, "conv-1"))).toEqual([userMessage("hi")]);
  });

  test("append accumulates onto the existing Transcript", async () => {
    const store = createMemoryConversationStore();
    await store.append(ref(alice, "conv-1"), [userMessage("first")]);
    await store.append(ref(alice, "conv-1"), [userMessage("second")]);
    const messages = await store.load(ref(alice, "conv-1"));
    expect(messages?.map((m) => (m as { content: string }).content)).toEqual(["first", "second"]);
  });

  test("two Principals using the identical conversation_id are scoped separately", async () => {
    const store = createMemoryConversationStore();
    await store.append(ref(alice, "shared-id"), [userMessage("alice's message")]);
    await store.append(ref(bob, "shared-id"), [userMessage("bob's message")]);

    expect(await store.load(ref(alice, "shared-id"))).toEqual([userMessage("alice's message")]);
    expect(await store.load(ref(bob, "shared-id"))).toEqual([userMessage("bob's message")]);
  });

  test("delete removes the Conversation and reports whether it existed", async () => {
    const store = createMemoryConversationStore();
    expect(await store.delete(ref(alice, "conv-1"))).toBe(false);

    await store.append(ref(alice, "conv-1"), [userMessage("hi")]);
    expect(await store.delete(ref(alice, "conv-1"))).toBe(true);
    expect(await store.load(ref(alice, "conv-1"))).toBeUndefined();
  });

  test("load returns a copy — mutating the result does not corrupt the store", async () => {
    const store = createMemoryConversationStore();
    await store.append(ref(alice, "conv-1"), [userMessage("hi")]);
    const loaded = await store.load(ref(alice, "conv-1"));
    loaded?.push(userMessage("should not persist"));
    expect(await store.load(ref(alice, "conv-1"))).toHaveLength(1);
  });
});
