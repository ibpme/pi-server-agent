# Implementing a tool-call progress UI on the client

This server executes Tools itself (`AssistantConfig.tools` — CONTEXT.md: Policy), rather than
asking the caller to execute them. Neither the OpenAI nor the Anthropic streaming spec has a
concept for that: both assume the client owns tool execution, and so both leave the client to
build its own progress UI locally, from its own function call's start/end — no wire signal
required. Since this server executes Tools invisibly to the client, it needs to say something
the standards don't: "a Tool started," "a Tool finished." That's what `x_activity` is for
(ADR-0005).

One opt-in exception: a **Client-executed Tool** (CONTEXT.md; ADR-0006) is declared by the
Assistant but run by the caller, and so travels the standard OpenAI `tool_calls` path instead of
this one. It is not a progress signal and produces no `x_activity` — see
[Client-executed Tools](#client-executed-tools-the-other-channel) below.

This document is for a client (an app, a UI, another service) consuming this server's SSE
stream and wanting to render live tool-call progress instead of a silent pause.

## Where `x_activity` appears

Only in the streaming response (`stream: true`). Each SSE chunk is otherwise a standard OpenAI
`chat.completion.chunk`; `x_activity`, when present, rides alongside `delta.content` /
`delta.reasoning_content` on `choices[0].delta`, never mixed into them:

```json
{
  "choices": [{
    "index": 0,
    "delta": { "x_activity": { "type": "tool_start", "toolCallId": "call_1", "toolName": "search_orders", "args": { "customerId": 42 } } },
    "finish_reason": null
  }]
}
```

The non-streaming response (`stream: false`) carries no Activity at all — it returns only once
the Run has stopped, so there is nothing left to narrate mid-flight. If your client's UI needs
progress, it must use `stream: true`.

## Event shapes

Five event types, tagged by `type`:

| `type` | Fields | Meaning |
|---|---|---|
| `tool_start` | `toolCallId`, `toolName`, `args` | A Tool call was dispatched. |
| `tool_update` | `toolCallId`, `toolName`, `partialResult` | The Tool reported partial progress (only for Tools that stream). |
| `tool_end` | `toolCallId`, `toolName`, `result`, `isError` | The Tool call finished — check `isError` before treating `result` as success output. |
| `compaction_start` | `tokensBefore` | Mid-Run context compaction began (only for an Assistant with `contextStrategy: "compact"`). |
| `compaction_end` | `tokensBefore`, `usage?` | Compaction finished. |

`toolCallId` is the correlation key across `tool_start` → `tool_update`* → `tool_end` for one
call. A single assistant turn can dispatch multiple Tool calls concurrently (bounded by
`AssistantConfig.toolConcurrency`, default 4) — key your UI state off `toolCallId`, not off
message order, since `tool_start`/`tool_end` pairs from different calls can interleave.

Every one of these describes a **server-executed** Tool. A Client-executed Tool never emits
`tool_start`/`tool_end`, so don't render a spinner waiting for one.

## What never appears

- **Tool-call/tool-result messages** in conversation history sent back to the client. They're
  part of the server's own Transcript (ADR-0003) and are never echoed on the wire — `x_activity`
  is a live progress signal, not a durable record the client is expected to replay. This holds
  for Client-executed Tools too: the pending call is handed over as a live `tool_calls` payload,
  not as replayed history.
- **`delta.tool_calls` or `finish_reason: "tool_calls"` for a server-executed Tool.** The client
  is never asked to execute one. Both fields *do* appear for a Client-executed Tool, and only
  for that — see below.

## Client-executed Tools: the other channel

A Client-executed Tool (ADR-0006) inverts the split this document exists for: the Assistant's
Policy still owns the name, description and schema, but the side effect happens on the caller's
side — prompting the user, reading local device state. There is nothing for the server to
narrate, so nothing rides on `x_activity`. Instead the Run *stops* and the call is handed over
in OpenAI's own shape, which a standard SDK already understands:

```json
{
  "choices": [{
    "index": 0,
    "delta": { "tool_calls": [{ "index": 0, "id": "call_1", "type": "function",
               "function": { "name": "ask_question", "arguments": "{\"question\":\"Which framing?\"}" } }] },
    "finish_reason": null
  }]
}
```

followed by a chunk carrying `finish_reason: "tool_calls"`. So a Run has three visible finish
reasons, not two: `"stop"`, `"length"`, and `"tool_calls"` — the last meaning "your turn." The
same thing appears on `stream: false` as `choices[0].message.tool_calls`.

Telling the two apart needs no heuristics: `x_activity` is a notification about a Tool the
server already ran, `tool_calls` is a request for one it will not run. They never describe the
same call, and the ordering is fixed — every server-executed Tool in the batch streams its
Activity first, so `finish_reason` still lands on the final chunk.

Answering is a normal request on the same `conversation_id` with a `role: "tool"` message; see
the README's *Client-executed Tools* section for the round-trip, the `x_is_error` convention for
failures and dismissals, and what happens if you ignore the call entirely (nothing breaks — it
reads as abandoned to the model).

## Minimal client implementation

```ts
const inFlight = new Map<string, { toolName: string; args: unknown }>();

for await (const chunk of sseStream) {
  const activity = chunk.choices[0]?.delta?.x_activity;
  // Anything else is an ordinary content/reasoning delta — or a `delta.tool_calls` hand-off,
  // which is a request to execute, not progress to render. Both are handled elsewhere.
  if (!activity) continue;

  switch (activity.type) {
    case "tool_start":
      inFlight.set(activity.toolCallId, { toolName: activity.toolName, args: activity.args });
      ui.showToolStarted(activity.toolCallId, activity.toolName);
      break;
    case "tool_update":
      ui.updateToolProgress(activity.toolCallId, activity.partialResult);
      break;
    case "tool_end":
      inFlight.delete(activity.toolCallId);
      ui.showToolFinished(activity.toolCallId, activity.isError);
      break;
    case "compaction_start":
      ui.showCompacting(true);
      break;
    case "compaction_end":
      ui.showCompacting(false);
      break;
  }
}
```

A standard OpenAI SDK parsing these chunks into typed objects will not surface `x_activity` at
all — it's an unrecognized field on `delta`, silently ignored by strict-typed clients. Reading it
requires either parsing the raw JSON chunk yourself or a client library that specifically knows
about this server's extension.

## Why not just use `delta.tool_calls`?

Because it means something different. `delta.tool_calls` is *a request* — "you (the client) go
run this." `x_activity` is *a notification* — "I (the server) already ran this, here's what
happened." Reusing `tool_calls` for the latter would make a standard OpenAI client believe it
owes an execution it doesn't.

ADR-0006 is what makes this more than a hypothetical: Client-executed Tools now use
`delta.tool_calls` for its genuine meaning, on the same stream. Had `x_activity` been folded into
it, the two would be indistinguishable and a client would have no way to know which calls it owed
a result for. Keeping them separate is what let the second feature land without breaking the
first.
