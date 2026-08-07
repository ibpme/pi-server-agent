---
status: accepted
---

# Non-standard fields carry an `x_` prefix, not `pi_`

Streaming responses report Activity (CONTEXT.md: which Tool started, which finished, when
compaction ran) on a namespaced `delta` field, kept separate from `delta.content` so hidden tool
traffic is never mistaken for assistant output. The non-streaming completion body separately
reports a Run's aggregated usage breakdown alongside the OpenAI-shaped `usage` field. Both fields
were originally named with a `pi_` prefix — `pi_activity` and `pi_usage` — after the
`@earendil-works/pi-ai` / `pi-agent-core` dependency this server is built on. Both are renamed to
the `x_` prefix: `x_activity` and `x_usage`.

`pi_`-prefixed fields read as if they belong to the `pi-ai`/`pi-agent-core` wire contract, or to
some `pi`-branded API standard. Neither is true: no OpenAI-compatible spec defines an activity
channel or a usage breakdown field, hosted or otherwise, and both fields are this server's own
invention — Activity solves for Tools that execute server-side, invisible to both the upstream
LLM provider and the calling client; the usage breakdown solves for a Run's true aggregated cost,
which OpenAI's own `usage` field can't represent once a Run makes more than one LLM call. The
`pi_` prefix ties both fields' names to an implementation detail (which library happens to be
vendored today) rather than to what the fields actually are.

## Considered options

- **Keep the `pi_` prefix.** Rejected: the name misattributes both fields to the `pi-*`
  dependency and invites a caller to assume standardization that doesn't exist. If
  `pi-ai`/`pi-agent-core` is ever replaced, the field names would carry stale lineage.
- **`x_` prefix.** Adopted. `x_` is the conventional marker for a non-standard wire extension
  (mirroring `X-` HTTP headers and the same convention other OpenAI-compatible servers use for
  their own extension fields) — it tells a reader or client author, at the call site, that these
  are not part of the OpenAI spec, without needing this ADR to know that. `activity` and `usage`
  keep their existing domain meaning unchanged.
- **`server_` prefix.** Rejected for v1: more explicit about *why* the fields exist (this is
  server-executed activity and server-computed usage, contrasted with the OpenAI standard's
  client-executes-the-tool model and single-call `usage`), but longer, and `x_` already carries
  "non-standard extension" without needing the extra word. Revisit if `x_` proves ambiguous in
  practice.

## Consequences

Breaking wire change: any caller reading `delta.pi_activity` or `pi_usage` today stops seeing
those fields until it switches to `delta.x_activity` / `x_usage`. There is exactly one shipped
consumer (this repo's own tests), so the migration cost is confined to this change.
