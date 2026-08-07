# pi-server-agent

An OpenAI-compatible HTTP chat server that runs configurable, non-coding assistants with
server-owned tools. It exposes a stateless-looking wire protocol (`POST /v1/chat/completions`,
`GET /v1/models`, `GET`/`DELETE /v1/conversations/:id`) over a server-owned agent runtime built
on `@earendil-works/pi-agent-core` and `@earendil-works/pi-ai`.

The OpenAI `model` field does not select an LLM — it selects a server-defined **Assistant**
(system prompt + model + tools), so callers can never pick a model, raise a thinking level, or
reach a tool the Assistant doesn't own. See `CONTEXT.md` for the full domain vocabulary and
`docs/adr/` for the design decisions behind this.

**Status**: M3 — persisted Conversations. A request with no `conversation_id` is Ephemeral: its
`messages` array is honoured verbatim and nothing is persisted (M2 behaviour, unchanged). A
request with `conversation_id` addresses a persisted Conversation scoped to the caller's
Principal (resolved from `Authorization: Bearer`): the stored Transcript is authoritative, so
only the trailing user turn is appended and the rest of `messages` is ignored (ADR-0003) — a
naive client that resends its whole history needs no special handling. Assistants may declare
Tools (`AgentTool` objects from `@earendil-works/pi-agent-core`); the server drives the tool
loop itself, persists the hidden tool traffic into the Transcript, and reports tool activity on
a namespaced `pi_activity` SSE field — callers are never asked to execute anything.

## Project structure

```
src/
  index.ts              Library entry point (createServer, types)
  types.ts              AssistantConfig / CreateServerOptions / ResolvedAssistant / Principal
  boot.ts               Resolves the Assistant roster against pi-ai's model catalogue
  server.ts             Bun.serve routes: /v1/models, /v1/chat/completions, /v1/conversations/:id
  run.ts                Drives an Agent run to completion or as an SSE stream
  auth/
    principal.ts          Authenticator type + staticKeyAuthenticator (env-var key list, default)
  conversations/
    store.ts               ConversationStore port (load / append / delete)
    memory-store.ts         In-memory implementation — tests, ephemeral deployments
    sqlite-store.ts         bun:sqlite implementation — zero extra dependency, durable
  tools/
    safety.ts            Per-tool timeout, output size cap, and concurrency cap
    add.ts                Example Tool (documentation and tests only, not a default capability)
  openai/
    messages.ts          OpenAI request messages -> pi-ai Messages
    completions.ts        pi-ai AssistantMessage -> OpenAI ChatCompletion / chunks / Activity
    errors.ts             Domain errors -> OpenAI-shaped error responses
test/                   bun:test suites (one per src module, plus faux-provider integration tests)
docs/
  adr/                  Accepted architecture decision records
  agents/               Notes for coding agents (issue tracker, domain docs conventions)
CONTEXT.md              Ubiquitous language / domain glossary
```

This package has no CLI entry point or `bin` — it's a library. Consumers import `createServer`
and supply their own Assistant roster and port.

## Setup

Requires [Bun](https://bun.sh) (this project targets Bun exclusively — see
`docs/adr/0004-bun-only-runtime.md`).

```bash
bun install
```

## Running it

Write a small entry script that configures the Assistant roster and starts the server:

```ts
// serve.ts
import { createServer } from "./src/index.ts";

await createServer({
  port: 3000,
  assistants: {
    "research-assistant": {
      systemPrompt: "You are a helpful research assistant.",
      model: "anthropic/claude-sonnet-4-5", // provider-alias/model-id from pi-ai's catalogue
    },
  },
});
```

An Assistant can also own Tools:

```ts
import { addTool } from "./src/tools/add.ts"; // ships for docs/tests only — not wired in by default

await createServer({
  assistants: {
    "research-assistant": {
      systemPrompt: "You are a helpful research assistant.",
      model: "anthropic/claude-sonnet-4-5",
      tools: [addTool],
      // toolTimeoutMs / toolMaxOutputBytes / toolConcurrency default to 30s / 50KB / 4
    },
  },
});
```

Set the credential env var expected by whichever provider(s) your Assistants reference (e.g.
`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`) — `boot()` fails fast with an actionable error if a
Model reference can't be resolved or its credentials are missing. Then run:

```bash
bun run serve.ts
```

Once running, it speaks the OpenAI Chat Completions API:

```bash
curl http://localhost:3000/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model": "research-assistant", "messages": [{"role": "user", "content": "hi"}]}'
```

`GET /v1/models` lists the configured Assistant roster (not the underlying LLM catalogue).

### Persisted Conversations

Add `conversation_id` to a request to address a persisted Conversation instead of an Ephemeral
one. This requires a Principal, resolved from `Authorization: Bearer` — by default via a static
key list read from `PI_SERVER_AGENT_API_KEYS` (comma-separated `principalId:key` pairs; a bare
key with no `:` is its own Principal id):

```bash
export PI_SERVER_AGENT_API_KEYS="alice:sk-alice-secret"

curl http://localhost:3000/v1/chat/completions \
  -H 'content-type: application/json' \
  -H 'authorization: Bearer sk-alice-secret' \
  -d '{"model": "research-assistant", "conversation_id": "conv-1", "messages": [{"role": "user", "content": "hi"}]}'
```

Subsequent requests only need their trailing user turn — the server appends it to the stored
Transcript and ignores whatever prefix the client sends (ADR-0003), so a naive client that
resends its whole history each time needs no special handling. `GET`/`DELETE
/v1/conversations/:id` read or remove a Conversation for the resolved Principal.

Conversations default to an in-memory `ConversationStore` (lost on restart). Pass a
`bun:sqlite`-backed one for durability, or a custom `authenticate` for anything beyond a static
key list — a database, an upstream auth service, JWTs:

```ts
import { Database } from "bun:sqlite";
import { createSqliteConversationStore } from "./src/conversations/sqlite-store.ts";

await createServer({
  assistants: { /* ... */ },
  conversationStore: createSqliteConversationStore(new Database("conversations.sqlite")),
});
```

## Development

```bash
bun test        # run the test suite
bun typecheck    # tsc --noEmit
```

Tests use pi-ai's `faux` provider (see `test/server.test.ts`, `test/boot.test.ts`) to exercise
the server without real credentials or network calls.

## Further reading

- `CONTEXT.md` — domain glossary (Assistant, Policy, Conversation, Run, ...)
- `docs/adr/` — accepted architecture decisions
- `docs/agents/issue-tracker.md` — where issues are tracked (GitHub Issues via `gh`)
- `docs/agents/domain.md` — conventions for maintaining the domain docs
