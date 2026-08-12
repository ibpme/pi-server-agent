---
status: accepted
---

# Some Tools may defer execution to the client

Every Tool today is defined **and executed** server-side (`src/tools/add.ts`'s
`execute`), and the Run never stops mid-way to hand a tool call to the caller —
`src/run.ts:242-246` explicitly hides `stopReason: "toolUse"` from the wire, with the
comment "Callers must never see finish_reason `tool_calls` — they are never asked to
execute anything." **This contradicts ADR-0003's stated premise** ("Tools execute
server-side") and needs to relax it for one specific, opt-in case: a Tool whose
side effect can only happen on the client (prompting the user, reading local device
state, etc.) rather than the server.

The goal is narrower than general client tool-calling: the **schema stays server-owned**
(no change — nothing in `src/openai/*` reads a `tools` field off the request body today,
so a client already cannot introduce a tool the Assistant's Policy didn't declare) while
**execution of specific, Policy-flagged tools moves to the client**, round-tripping
through the wire the same way OpenAI's standard `tool_calls` flow does.

## Prior art already in the codebase

`src/openai/messages.ts:59-61` rejects incoming `role: "tool"` messages today with
`"Client Tool messages are not yet supported"` — the wire format for the client's half
of this round-trip was anticipated but never implemented. This ADR is that
implementation's design.

## Library constraints (`@earendil-works/pi-agent-core`)

`node_modules/@earendil-works/pi-agent-core/dist/{types,agent}.d.ts` has no "declare a
tool but don't execute it" mode: `AgentTool.execute` is required, `beforeToolCall` only
blocks (synthetic error result, not a pause), `afterToolCall` only overrides an
already-executed result. Two hooks compose into what we need:

- `shouldStopAfterTurn(context)` fires after a turn's tool results are appended but
  before the next provider request — it can force the Run to stop, and its
  `context.toolResults` is enough to detect "this turn contains an unresolved
  client-tool call."
- `Agent.continue()` — "Continue from the current transcript. The last message must be
  a user or tool-result message" — is the resumption primitive.

So this is built in `pi-server-agent`, not provided by the dependency.

## Decision

1. **Declaring a client-executed tool.** `toClientTool(spec)` (`src/tools/client.ts`)
   produces an `AgentTool` marked `clientExecuted: true` whose `execute` never runs
   business logic — it returns a placeholder `AgentToolResult` that is stripped before
   the Transcript is written and never reaches the model. Argument validation still
   happens server-side for free via the tool's TypeBox `parameters`, because the agent
   loop validates before it calls `execute`; only *execution* is deferred. The marker
   lives on the Tool value rather than on `ResolvedAssistant`, so `applyToolSafety`'s
   spread-based wrappers carry it through with no parallel field to maintain.

2. **Stopping the Run.** `run.ts` composes a `shouldStopAfterTurn` **onto** whatever hook
   is already installed, because `applyContextStrategy` assigns this same hook for the
   `"error"` and `"compact"` strategies and its `afterRun` depends on the overflow figure
   that hook records as a side effect. The existing hook is always called, always first,
   and its answer is OR-ed rather than short-circuited past.

   The check reads the *assistant message's own tool calls* (`context.message`), not the
   placeholder results in `context.toolResults`. That is what lets a **mixed batch** work:
   client-executed and server-executed Tools may sit in one Assistant and be called in one
   turn. The server tools do real work and their results persist normally; the Run then
   stops and hands every client-executed call in that batch to the caller at once. Reading
   the assistant message also sidesteps pi-agent-core's per-result `terminate` flag, which
   only fires when *every* result in a batch agrees — the opposite of what is needed here.

3. **Surfacing it on the wire.** Non-streaming, `toChatCompletion` takes the pending calls
   and emits a real OpenAI `tool_calls` array; `message.stopReason` is `"toolUse"`, so the
   existing `mapFinishReason` already reports `finish_reason: "tool_calls"` beside it.
   Streaming emits a `delta.tool_calls` chunk followed by a bare `finish_reason` chunk —
   and emits them only **after the Run has settled**, not at the assistant turn's
   `message_end`. That event fires before the batch has even executed, so emitting there
   would put a mixed batch's server-side `x_activity` *after* the finish chunk. A
   client-executed Tool's placeholder execution is kept off the Activity channel entirely:
   reporting a placeholder result the caller is itself about to compute is pure noise.

   This is the one legitimate exception to the old "callers must never see finish_reason
   `tool_calls`" comment in `run.ts`, which is updated alongside this code.

4. **Persisting the half-finished Run.** The assistant's `toolUse` message is persisted as
   is, with the client-executed call still open; the placeholder result is stripped. No
   `ConversationStore` change: the pending set is *inferred* by scanning backwards from the
   Transcript tail for tool calls with no matching result (`findUnresolvedToolCalls`), and
   the roster of client-executed names comes from the resolved Assistant, which the request
   already has in hand via `body.model`. A follow-up request's `tool_call_id` is validated
   against that set: **this**, not the ignored `tools` request field, is the actual guard
   against a client forging a tool result the server never asked for. Every pending call
   must be answered in the same follow-up request, since the Run resumes from the whole
   batch.

5. **Resuming.** `toToolResultMessages` (`src/openai/messages.ts`) builds real
   `ToolResultMessage`s from the request's trailing `role: "tool"` messages, taking
   `toolName` from the pending call (OpenAI's wire format carries only `tool_call_id` and
   `content`) and `isError` from an optional namespaced `x_is_error` flag (ADR-0005), so a
   client-side failure or a dismissal reads to the model as a normal failed tool result.
   `server.ts` appends them to the loaded Transcript and both Run entry points drive the
   Agent via `agent.continue()` instead of `agent.prompt()` when the prompt is empty —
   rather than a third entry point, which would have duplicated both bodies wholesale.

6. **Abandonment.** A caller that sends a fresh `role: "user"` turn while a call is
   outstanding gets synthetic error results written for every open call first
   (`toAbandonedToolResults`) — the same idiom ADR-0003 applies to Cancellation, and for
   the same reason: appending a user turn over an unmatched `tool_use` block would brick
   the Conversation against providers that reject it. A pending call therefore never needs
   an expiry: the Conversation always has a way forward, and the abandonment stays legible
   to the model so it can re-ask or carry on.

### Worked example: `ask_question`

```ts
const askQuestionTool = toClientTool({
  name: "ask_question",
  label: "Ask the user",
  description: "Ask the user a question and wait for their answer.",
  parameters: Type.Object({
    question: Type.String(),
    options: Type.Optional(Type.Array(Type.String())), // omit for free-text
  }),
});
```

1. The LLM calls `ask_question`. The Run stops; the response carries
   `finish_reason: "tool_calls"` with `id`, `name: "ask_question"`, `arguments`.
2. The client renders a UI from `name`/`question`/`options` — purely a client-side
   decision; the server never sends markup.
3. The user answers. The client sends a follow-up request on the same
   `conversation_id`:
   ```json
   { "role": "tool", "tool_call_id": "<server-issued id>", "content": "Blue" }
   ```
   `content` becomes the model-visible `ToolResultMessage.content[0].text` directly —
   for `options`, send the literal chosen string, not an index.
4. The server validates `tool_call_id`, appends the result, resumes via
   `agent.continue()`.

**Dismissal convention:** the Run cannot resume without *some* result, so a client can't
silently drop the question. `x_is_error` makes the declined case first-class rather than a
per-integration convention:
```json
{ "role": "tool", "tool_call_id": "...", "content": "User dismissed the question without answering.", "x_is_error": true }
```

## Considered options

- **Let the client send a `tools` array and execute anything the model calls**
  (standard OpenAI passthrough). Rejected: this is exactly what CONTEXT.md's Tool
  definition and the server's whole Policy model exist to prevent — Tools are
  server-owned, not caller-supplied. Out of scope for this ADR entirely.
- **Forbid an Assistant from owning both client-executed and server-executed Tools**, so
  a batch is never mixed. Rejected: it is far more restrictive than forbidding mixed
  *batches*, and it makes `ask_question` — the motivating example — unusable alongside
  any real Tool. Mixed batches turned out tractable anyway, because server results are
  real and persist normally; only the placeholders are stripped.
- **Per-tool `terminate` flags instead of `shouldStopAfterTurn`.** Rejected: `terminate`
  only fires when every finalized result in a batch agrees, which would force every Tool
  on an Assistant's roster to cooperate with a policy that concerns one of them.
- **An explicit `pendingToolCalls` column on the ConversationStore.** Rejected: it costs
  the port plus both implementations plus a migration, and buys nothing. Its stated
  objection — that inference conflates "an unresolved toolCall" with "a Policy-declared
  client-executed call" — dissolves, because the resolved Assistant, and therefore its
  client-executed roster, is already in hand at request time via `body.model`.
- **Reject a new user turn while a call is pending**, with a typed error. Rejected in
  favour of synthetic abandoned results: a client that loses the pending id would have no
  escape short of deleting the Conversation, and it would make a pending-call expiry
  mechanism load-bearing.

## Consequences

- ADR-0003's "Tools execute server-side" premise gains an explicit, opt-in exception, and
  carries a cross-reference note to this ADR rather than being rewritten.
- `CONTEXT.md` gains **Client-executed Tool** as its own term; **Tool** and **Run** each
  gain a clause pointing at it rather than being redefined.
- `applyToolSafety` (`src/tools/safety.ts`) still wraps client-executed Tools, deliberately.
  Its three guards wrap `execute`, which here returns a placeholder immediately: the timeout
  races a promise that has already resolved, the output cap caps a short constant, and the
  concurrency semaphore is acquired and released in the same tick. Bypassing it would add a
  branch for no behavioural difference. "How long may a client take to answer" is a
  different question from `toolTimeoutMs`, and needs no answer here — see below.
- There is no expiry on a pending call. Because an abandoning caller writes synthetic
  results and proceeds (Decision 6), a Conversation can never be stuck waiting: the worst
  case is a stale open call that the next turn closes. Time-based expiry would need a
  sweeper and a notion of "the client is gone" that a stateless HTTP surface does not have.
- A caller that ignores `finish_reason: "tool_calls"` and simply sends its next user
  message still works — it just reads as an abandoned question to the model. Wire
  compatibility does not require the client to implement the round-trip, only to implement
  it if it wants the answer to matter.
