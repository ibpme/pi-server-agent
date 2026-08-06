import { Database } from "bun:sqlite";
import type { Message } from "@earendil-works/pi-ai";
import type { Principal } from "../types.ts";
import type { ConversationStore } from "./store.ts";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS conversations (
    principal_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    messages TEXT NOT NULL,
    PRIMARY KEY (principal_id, conversation_id)
  )
`;

/**
 * `bun:sqlite` ConversationStore — zero extra dependency, durable across restarts. Each
 * Conversation's Transcript is one JSON-serialized row; `append` reads, concatenates, and
 * rewrites it rather than appending in place, which is fine at this milestone's scale. A
 * Postgres implementation would satisfy the same `ConversationStore` port with a `jsonb` column
 * (or normalized message rows) behind identical `load`/`append`/`delete` queries.
 *
 * Defaults to an in-memory SQLite database — pass a file-backed `Database` for real persistence
 * (e.g. `new Database("conversations.sqlite")`).
 */
export function createSqliteConversationStore(db: Database = new Database(":memory:")): ConversationStore {
  db.run(SCHEMA);
  const selectStmt = db.query<{ messages: string }, [string, string]>(
    "SELECT messages FROM conversations WHERE principal_id = ? AND conversation_id = ?",
  );
  const upsertStmt = db.query<unknown, [string, string, string]>(
    `INSERT INTO conversations (principal_id, conversation_id, messages) VALUES (?, ?, ?)
     ON CONFLICT (principal_id, conversation_id) DO UPDATE SET messages = excluded.messages`,
  );
  const deleteStmt = db.query<unknown, [string, string]>("DELETE FROM conversations WHERE principal_id = ? AND conversation_id = ?");

  return {
    async load(principal, conversationId) {
      const row = selectStmt.get(principal.id, conversationId);
      return row ? (JSON.parse(row.messages) as Message[]) : undefined;
    },
    async append(principal, conversationId, messages) {
      const row = selectStmt.get(principal.id, conversationId);
      const existing: Message[] = row ? JSON.parse(row.messages) : [];
      upsertStmt.run(principal.id, conversationId, JSON.stringify([...existing, ...messages]));
    },
    async delete(principal, conversationId) {
      const { changes } = deleteStmt.run(principal.id, conversationId);
      return changes > 0;
    },
  };
}
