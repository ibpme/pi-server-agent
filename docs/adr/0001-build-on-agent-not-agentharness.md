---
status: accepted
---

# Build the runtime on `Agent`, not `AgentHarness`

`@earendil-works/pi-agent-core` declares an `AgentHarness`/`AgentLane` API that is almost
exactly what this server needs — prompting, steering, cancellation, compaction, persistence
and crash recovery over a durable session. At 0.84.0 it is a **stub**: `AgentHarness.create()`
throws `HarnessNotImplemented("create.restore")` and every operational method
(`prompt`, `abort`, `steer`, `compact`, `resume`, `watch`, …) returns
`this.unavailable(...)`, which rejects with `HarnessNotImplemented`. Only the *types* are
real. We therefore build on the implemented `Agent` class and add our own thin persistence
layer, deliberately implementing a subset and skipping lanes, branching and tree navigation.

## Considered options

- **Conform to the declared `AgentLane` interface** so upstream's eventual implementation
  becomes a drop-in replacement. Rejected: the contract spans lanes, tree navigation, branch
  summaries, deferred operations, operation records, crash recovery and a manual
  `peekAction`/`executeAction` drive mode — a very large surface for a minimal server, and
  still unstable at 0.x.
- **Drive `agentLoop`/`agentLoopContinue` directly.** Rejected: upstream documents these
  streams as observational — they do not await event handlers before proceeding to tool
  preflight, so we would lose the message barrier that guarantees `beforeToolCall` sees state
  already including the assistant message that requested the call.

## Consequences

Without this record the codebase looks like gratuitous reinvention of a shipped API. Revisit
when upstream ships a working `AgentHarness`: much of our runtime layer becomes deletable,
but only the subset we actually use needs migrating.
