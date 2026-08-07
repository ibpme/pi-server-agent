# Implementing a tool-call progress UI on the client

This server executes Tools itself (`AssistantConfig.tools` — CONTEXT.md: Policy), rather than
asking the caller to execute them. Neither the OpenAI nor the Anthropic streaming spec has a
concept for that: both assume the client owns tool execution, and so both leave the client to
build its own progress UI locally, from its own function call's start/end — no wire signal
required. Since this server executes Tools invisibly to the client, it needs to say something
the standards don't: "a Tool started," "a Tool finished." That's what `x_activity` is for
(ADR-0005).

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

The non-streaming response (`stream: false`) carries no Activity at all — by the time it
returns, every Tool the Run needed has already run to completion, so there is nothing left to
narrate mid-flight. If your client's UI needs progress, it must use `stream: true`.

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

## What never appears

- **`delta.tool_calls`** — this server deliberately never sends it. Tools are server-owned; the
  client is never asked to execute anything itself (see `run.ts`'s note on suppressing
  `finish_reason: "tool_calls"`).
- **`finish_reason: "tool_calls"`** — for the same reason. A Run's only visible finish reasons
  are `"stop"` and `"length"`.
- **Tool-call/tool-result messages** in conversation history sent back to the client. They're
  part of the server's own Transcript (ADR-0003) and are never echoed on the wire — `x_activity`
  is a live progress signal, not a durable record the client is expected to replay.

## Minimal client implementation

```ts
const inFlight = new Map<string, { toolName: string; args: unknown }>();

for await (const chunk of sseStream) {
  const activity = chunk.choices[0]?.delta?.x_activity;
  if (!activity) continue; // ordinary content/reasoning delta — handle separately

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
owes an execution it doesn't, and would collide with any future support for genuinely
client-executed Tools this server might add. Keeping them separate keeps both meanings
unambiguous.
