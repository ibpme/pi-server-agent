import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createSqliteConversationStore } from "../../src/conversations/sqlite-store.ts";
import type { Message } from "@earendil-works/pi-ai";

const alice = { id: "alice" };
const bob = { id: "bob" };

function userMessage(content: string): Message {
  return { role: "user", content, timestamp: 0 };
}

describe("createSqliteConversationStore", () => {
  test("load returns undefined for a Conversation that was never created", async () => {
    const store = createSqliteConversationStore();
    expect(await store.load(alice, "conv-1")).toBeUndefined();
  });

  test("append creates the Conversation on first use and accumulates on repeat calls", async () => {
    const store = createSqliteConversationStore();
    await store.append(alice, "conv-1", [userMessage("first")]);
    await store.append(alice, "conv-1", [userMessage("second")]);
    const messages = await store.load(alice, "conv-1");
    expect(messages?.map((m) => (m as { content: string }).content)).toEqual(["first", "second"]);
  });

  test("two Principals using the identical conversation_id are scoped separately", async () => {
    const store = createSqliteConversationStore();
    await store.append(alice, "shared-id", [userMessage("alice's message")]);
    await store.append(bob, "shared-id", [userMessage("bob's message")]);

    expect(await store.load(alice, "shared-id")).toEqual([userMessage("alice's message")]);
    expect(await store.load(bob, "shared-id")).toEqual([userMessage("bob's message")]);
  });

  test("delete removes the Conversation and reports whether it existed", async () => {
    const store = createSqliteConversationStore();
    expect(await store.delete(alice, "conv-1")).toBe(false);

    await store.append(alice, "conv-1", [userMessage("hi")]);
    expect(await store.delete(alice, "conv-1")).toBe(true);
    expect(await store.load(alice, "conv-1")).toBeUndefined();
  });

  test("data survives across store instances backed by the same Database (durability seam)", async () => {
    const db = new Database(":memory:");
    const first = createSqliteConversationStore(db);
    await first.append(alice, "conv-1", [userMessage("hi")]);

    const second = createSqliteConversationStore(db);
    expect(await second.load(alice, "conv-1")).toEqual([userMessage("hi")]);
  });
});
