import { Database } from "bun:sqlite";
import type { Message } from "@earendil-works/pi-ai";
import type { ConversationRef, ConversationStore } from "./store.ts";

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
 * rewrites it rather than appending in place, which is fine at this milestone's scale. See
 * `store.ts` for the Postgres migration seam.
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
    async load(ref: ConversationRef) {
      const row = selectStmt.get(ref.principal.id, ref.conversationId);
      return row ? (JSON.parse(row.messages) as Message[]) : undefined;
    },
    async append(ref: ConversationRef, messages) {
      const row = selectStmt.get(ref.principal.id, ref.conversationId);
      const existing: Message[] = row ? JSON.parse(row.messages) : [];
      upsertStmt.run(ref.principal.id, ref.conversationId, JSON.stringify([...existing, ...messages]));
    },
    async delete(ref: ConversationRef) {
      const { changes } = deleteStmt.run(ref.principal.id, ref.conversationId);
      return changes > 0;
    },
  };
}
