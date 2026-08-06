# pi-server-agent

An OpenAI-compatible HTTP chat server that runs configurable, non-coding assistants with
server-owned tools. It exposes a stateless-looking wire protocol (`POST /v1/chat/completions`,
`GET /v1/models`) over a server-owned agent runtime built on `@earendil-works/pi-agent-core` and
`@earendil-works/pi-ai`.

The OpenAI `model` field does not select an LLM — it selects a server-defined **Assistant**
(system prompt + model + tools), so callers can never pick a model, raise a thinking level, or
reach a tool the Assistant doesn't own. See `CONTEXT.md` for the full domain vocabulary and
`docs/adr/` for the design decisions behind this.

**Status**: M2 — ephemeral chat with server-owned Tools. Every request must carry its full
`messages` array; there is no `conversation_id` / persisted history yet. Assistants may declare
Tools (`AgentTool` objects from `@earendil-works/pi-agent-core`); the server drives the tool
loop itself and reports tool activity on a namespaced `pi_activity` SSE field — callers are
never asked to execute anything.

## Project structure

```
src/
  index.ts              Library entry point (createServer, types)
  types.ts              AssistantConfig / CreateServerOptions / ResolvedAssistant
  boot.ts               Resolves the Assistant roster against pi-ai's model catalogue
  server.ts             Bun.serve routes: /v1/models, /v1/chat/completions
  run.ts                Drives an Agent run to completion or as an SSE stream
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
