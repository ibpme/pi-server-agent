---
status: accepted
---

# Bun is the only supported runtime

The server targets Bun exclusively. An earlier decision in the same design session was
"Bun-first with a Node-capable core", and it was deliberately reversed once the cost of Node
support was priced against what Bun provides natively.

Bun supplies, with zero dependencies, everything the HTTP surface needs: `Bun.serve`'s native
`routes` object with typed path params, SSE over `ReadableStream`, and a `req.signal` that fires
on client disconnect — verified, and wired straight into Run cancellation. It also removes three
further dependencies: `bun:sqlite` backs the SQLite `ConversationStore`, `bun test` is the test
runner, and native TypeScript execution removes the dev build step. Keeping Node capable would
have required a fetch-to-`node:http` bridge (Node 22 does not accept fetch handlers), a second
SQLite adapter, and a second test story.

## Consequences

Node consumers cannot install this package, which is a real cost for something intended to be
depended on. Note the upstream pi packages themselves declare `engines.node >= 22.19` and are
runtime-agnostic, so the exclusion is ours, not inherited — reversing it means restoring the
bridge and the second storage adapter, not changing the runtime core.

`bun build --compile` needs care and is not assumed to work as-is: pi-ai defers provider SDK
loading through lazy API wrappers, and bundling folds reachable lazy chunks into the bundle
unless code splitting applies — so compiling to a single binary partly defeats the lazy
per-alias provider loading this server relies on. Amazon Bedrock is a further special case, as
its AWS SDK is reached through a bundler-opaque Node-only import and needs an explicit
implementation override to be bundled at all.
