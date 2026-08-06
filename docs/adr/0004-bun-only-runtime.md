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

`bun build --compile` remains a plausible deployment shape, which is why provider SDKs are
registered **eagerly** for now rather than dynamically imported per Model reference alias.
Lazy per-alias loading was designed and verified — pi-ai's `providers/<kebab-alias>` modules
export a `<camelAlias>Provider` factory by strict convention — but bundling folds reachable
lazy chunks into the bundle unless code splitting applies, so laziness would not survive
compilation anyway. Eager registration is the simpler and more honest default; the lazy path
stays available if install weight or cold start ever justifies it, since it is a boot-time
concern with no effect on the wire contract.

Amazon Bedrock is a further special case: its AWS SDK is reached through a bundler-opaque
Node-only import and needs an explicit implementation override to be bundled at all.
