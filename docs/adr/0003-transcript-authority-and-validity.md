---
status: accepted
---

# The stored Transcript is authoritative and always provider-valid

Two coupled rules govern the Transcript. Both are non-obvious and neither is safe to relax.

**The Transcript is authoritative; the request's `messages` prefix is ignored.** When a request
carries a `conversation_id`, the server appends only the trailing user turn. This is not
laziness about validation: because Tools execute server-side and their traffic is hidden from
callers, the Transcript contains assistant `tool_calls` and `tool` result messages the caller
never saw. A caller replaying its own history can therefore *never* produce something matching
the Transcript — divergence is the normal case, not an error. Ignoring the prefix means naive
SDKs that resend everything and efficient clients that send one message both work, on one code
path.

**The Transcript is always a valid provider context.** A Run may be cancelled between an
assistant message requesting tool calls and those calls resolving. Persisting that as-is leaves
an unanswered tool call, which providers reject (Anthropic errors on a `tool_use` with no
matching `tool_result`) — permanently bricking the Conversation, because every subsequent turn
fails. So Cancellation keeps partial assistant output and writes a synthetic error result for
every unresolved tool call.

## Considered options

- **Client-authoritative overwrite.** Rejected: destroys the hidden tool history on every turn,
  so the model loses its own tool trace and persistence degrades to a write-only log.
- **Reject requests whose history diverges from the Transcript.** Rejected: divergence is
  guaranteed by design, so this would reject every request.
- **Discard the partial turn on Cancellation.** Rejected: simpler to state, but throws away
  work and leaves the model unaware it was interrupted, which breaks "stop, that's enough, now
  do X" as a natural next turn.

## Consequences

Any future code path that writes to the Transcript must uphold the validity rule. The synthetic
cancelled result is visible to the model on the next turn — intended, as it is what makes an
interruption legible.

**Note (ADR-0006):** "Tools execute server-side" above is the default, not an absolute —
ADR-0006 (proposed) carves out an opt-in exception for client-executed Tools, where a Run may
legitimately persist an assistant `toolUse` message with no matching result yet, awaiting a
follow-up request. That is a deliberate, tracked-pending gap, not the Cancellation gap this ADR
closes.
