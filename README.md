# pi-server-agent

An OpenAI-compatible HTTP chat server that runs configurable, non-coding assistants with
server-owned tools. It exposes a stateless-looking wire protocol (`POST /v1/chat/completions`,
`GET /v1/models`, `GET`/`DELETE /v1/conversations/:id`) over a server-owned agent runtime built
on `@earendil-works/pi-agent-core` and `@earendil-works/pi-ai`.

The OpenAI `model` field does not select an LLM — it selects a server-defined **Assistant**
(system prompt + model + tools), so callers can never pick a model, raise a thinking level, or
reach a tool the Assistant doesn't own. See `CONTEXT.md` for the full domain vocabulary and
`docs/adr/` for the design decisions behind this.

**Status**: M6 — Client-executed Tools. A request with no
`conversation_id` is Ephemeral: its `messages` array is honoured verbatim and nothing is
persisted (M2 behaviour, unchanged). A request with `conversation_id` addresses a persisted
Conversation scoped to the caller's Principal (resolved from `Authorization: Bearer`): the
stored Transcript is authoritative, so only the trailing user turn is appended and the rest of
`messages` is ignored (ADR-0003) — a naive client that resends its whole history needs no
special handling. Assistants may declare Tools (`AgentTool` objects from
`@earendil-works/pi-agent-core`); the server drives the tool loop itself, persists the hidden
tool traffic into the Transcript, and reports tool activity on a namespaced `x_activity` SSE
field. An Assistant may also declare **client-executed** Tools with `toClientTool` — the schema
stays server-owned, but the Run stops on such a call and hands it to the caller as a real
`finish_reason: "tool_calls"` response, which the caller answers with a `role: "tool"` message on
the same `conversation_id` (ADR-0006). A Conversation with an active Run rejects a concurrent
chat request with `409 run_in_progress`; `POST /v1/conversations/:id/cancel` and `.../steer`
reach that Run's live Agent instance to end it early or redirect it mid-flight. Each Assistant
also declares a `contextStrategy` for running out of context window — reject the Run (the
default), summarise older history, or drop oldest turns — never chosen by a caller.

## Project structure

```
src/
  index.ts              Library entry point (createServer, types)
  types.ts              AssistantConfig / CreateServerOptions / ResolvedAssistant / Principal
  boot.ts               Resolves the Assistant roster against pi-ai's model catalogue
  server.ts             Bun.serve routes: /v1/models, /v1/chat/completions, /v1/conversations/:id (+ /cancel, /steer)
  run.ts                Drives an Agent run to completion or as an SSE stream
  run-registry.ts       Live-run registry backing single-Run enforcement, Cancellation, Steering
  context/
    strategy.ts           Context strategy: reject, compact (pi's compaction primitives), truncate
  auth/
    principal.ts          Authenticator type + staticKeyAuthenticator (env-var key list, default)
  conversations/
    store.ts               ConversationStore port (load / append / delete)
    memory-store.ts         In-memory implementation — tests, ephemeral deployments
    sqlite-store.ts         bun:sqlite implementation — zero extra dependency, durable
  tools/
    safety.ts            Per-tool timeout, output size cap, and concurrency cap
    client.ts             toClientTool + the pending-call bookkeeping behind client-executed Tools
    add.ts                Example server-executed Tool (documentation and tests only)
    ask-question.ts       Example client-executed Tool (documentation and tests only)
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

An Assistant can also declare how it responds to running out of context window
(`contextStrategy`, default `"error"`):

```ts
await createServer({
  assistants: {
    "research-assistant": {
      systemPrompt: "You are a helpful research assistant.",
      model: "anthropic/claude-sonnet-4-5",
      contextStrategy: "compact", // "error" (default) | "compact" | "truncate"
    },
  },
});
```

- `"error"` (default): reject the Run with a typed `ContextLimitError` reporting tokens and the
  limit — no hidden LLM calls, no silent memory loss.
- `"compact"`: summarise older history into the live Transcript using pi's own compaction
  primitives, keeping the Run alive across the window boundary. Surfaced on the `x_activity` SSE
  field as `compaction_start`/`compaction_end`, and its token cost is folded into a non-streaming
  Run's aggregated `x_usage` (streaming has no Run-level usage total to fold into yet — the cost
  is still visible per-event via `compaction_end.usage`).
- `"truncate"`: drop the oldest whole turns before each LLM call, always keeping the system
  prompt and a recent token budget.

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

### Run lifecycle: Cancellation, Steering, single-Run enforcement

A Conversation runs at most one Run at a time — a chat request that arrives while one is already
active gets `409 run_in_progress` rather than being queued or auto-cancelling the first. A
disconnecting client (`req.signal`, verified to fire on Bun) cancels its own Run automatically;
`POST /v1/conversations/:id/cancel` does the same from a separate connection:

```bash
curl -X POST http://localhost:3000/v1/conversations/conv-1/cancel \
  -H 'authorization: Bearer sk-alice-secret'   # 204; 404 run_not_found if nothing is active
```

Either way, Cancellation keeps whatever partial assistant output the Run produced and writes a
synthetic error result for every tool call still unresolved (ADR-0003) — the Transcript stays a
valid provider context, so the next turn just works, including "stop, that's enough, now do X".

`POST /v1/conversations/:id/steer` redirects a Run already in flight by injecting a message that
lands after the current tool batch and before the next LLM call:

```bash
curl -X POST http://localhost:3000/v1/conversations/conv-1/steer \
  -H 'content-type: application/json' \
  -H 'authorization: Bearer sk-alice-secret' \
  -d '{"content": "actually, focus on X instead"}'   # 202; 404 run_not_found if nothing is active
```

The effect lands on the SSE stream held by whoever's connection started the Run, not the caller
of `/steer` — a disconnect aborts, so a live Run always has exactly one connected streamer. Both
endpoints only reach a Run in the process that's driving it (single-process reach); a multi-node
deployment needs sticky routing by `conversation_id` for them to work.

### Client-executed Tools

Some capabilities can only happen on the caller's side — asking the user a question, reading
local device state. `toClientTool` declares one: the Assistant's Policy still owns the name, the
description and the TypeBox schema, and the caller still cannot introduce a Tool (nothing reads a
`tools` field off the request body). Only the *execution* moves.

```ts
import { askQuestionTool, createServer, toClientTool } from "./src/index.ts";

await createServer({
  assistants: {
    "research-assistant": {
      systemPrompt: "You are a helpful research assistant.",
      model: "anthropic/claude-sonnet-4-5",
      tools: [askQuestionTool], // may sit alongside server-executed Tools
    },
  },
});
```

When the model calls one, the Run stops and the response is a real OpenAI tool call — the only
case where a caller sees `finish_reason: "tool_calls"`:

```json
{
  "choices": [{
    "index": 0,
    "message": {
      "role": "assistant",
      "content": "",
      "tool_calls": [{
        "id": "call-1",
        "type": "function",
        "function": { "name": "ask_question", "arguments": "{\"question\":\"Which framing?\",\"options\":[\"Cost\",\"Speed\"]}" }
      }]
    },
    "finish_reason": "tool_calls"
  }]
}
```

Streaming carries the same thing as a `delta.tool_calls` chunk followed by the `finish_reason`
chunk. The client renders whatever UI it likes — the server sends question text and an option
list, never markup — and answers on the same `conversation_id`:

```bash
curl http://localhost:3000/v1/chat/completions \
  -H 'content-type: application/json' \
  -H 'authorization: Bearer sk-alice-secret' \
  -d '{"model": "research-assistant", "conversation_id": "conv-1",
       "messages": [{"role": "tool", "tool_call_id": "call-1", "content": "Cost"}]}'
```

`content` becomes what the model sees, so send the chosen option's literal string rather than an
index. Add `"x_is_error": true` to report a client-side failure or a dismissal — the model then
sees a normal declined tool result and can re-ask or move on. A `tool_call_id` the server never
issued is rejected with `400`; that check, not the ignored `tools` request field, is what stops a
caller forging a result.

Nothing expires. A caller that walks away and sends an ordinary user turn instead gets synthetic
error results written for the open calls first (the same idiom as Cancellation, ADR-0003), so the
Conversation stays a valid provider context and simply carries on.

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
- `docs/tool-call-progress-ui.md` — client-side guide to both tool channels: `x_activity`
  progress for server-executed Tools, `tool_calls` hand-off for client-executed ones
- `docs/agents/issue-tracker.md` — where issues are tracked (GitHub Issues via `gh`)
- `docs/agents/domain.md` — conventions for maintaining the domain docs
