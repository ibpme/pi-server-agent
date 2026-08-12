# pi-server-agent

An OpenAI-compatible HTTP chat server that runs configurable, non-coding assistants with
server-owned tools. It exposes a stateless-looking wire protocol over a server-owned agent
runtime built on `@earendil-works/pi-agent-core` and `@earendil-works/pi-ai`.

## Language

### Assistant configuration

**Assistant**:
A named, server-defined policy that owns a system prompt, an LLM (provider + model), and its
own set of Tools. Selected by callers through the OpenAI `model` request field and listed by
`GET /v1/models`. Not the `assistant` message role, and not OpenAI's Assistants API.
_Avoid_: Agent, bot, persona, profile

**Policy**:
The content of an Assistant — what it is allowed to be and do. Always server-owned; never
supplied or overridden by a caller.
_Avoid_: Config, settings, preset

**Model reference**:
An Assistant's `provider-alias/model-id` string, resolved at boot against pi-ai's catalogue.
The alias determines both which provider module loads and which credential environment
variable is expected.
_Avoid_: Model name, model config, LLM string

**Tool**:
A capability an Assistant may invoke, owned by that Assistant rather than by the server.
Two Assistants share a Tool by referencing the same value; there is no central registry and
no name-based grant. Executes server-side unless declared a Client-executed Tool.
_Avoid_: Function, capability, plugin, skill

**Client-executed Tool**:
A Tool whose schema is server-owned like any other, but whose execution belongs to the caller —
prompting the user, reading local device state. The Run stops on such a call and hands it to the
caller as a real OpenAI `tool_calls` response; the caller answers on a follow-up request against
the same Conversation. Declared with `toClientTool`, never introduced by a caller (ADR-0006).
_Avoid_: Client tool, remote tool, passthrough tool, function calling

### Conversation state

**Conversation**:
A persisted, server-owned message history addressed by a caller-chosen `conversation_id` and
scoped to a Principal. Created on first use. Not pi-agent-core's `Session`, whose lane and
branching model this server deliberately does not adopt.
_Avoid_: Thread, chat, session, dialogue

**Transcript**:
The authoritative stored message sequence of a Conversation, including the tool traffic that
callers never see. The server's own record, not a mirror of what any caller sent.
_Avoid_: History, log, messages

**Ephemeral request**:
A request carrying no `conversation_id`. Its `messages` array is honoured verbatim, nothing
is persisted, and behaviour matches stateless OpenAI exactly.
_Avoid_: Stateless request, one-shot, anonymous conversation

**Principal**:
The identity a caller's API key resolves to, and the scope a Conversation belongs to. Two
Principals using the same `conversation_id` address two unrelated Conversations.
_Avoid_: User, tenant, client, account

### Execution

**Run**:
One caller request driven to a stopping point, spanning however many LLM calls and tool
batches that takes. The unit that can be cancelled, and the only time an agent instance
exists in memory. A Client-executed Tool call is one such stopping point: the Run ends there and
a later request resumes the Conversation from the caller's result.
_Avoid_: Turn, request, job, invocation

**Cancellation**:
Ending a Run before it reaches its natural stopping point. Leaves the Transcript
provider-valid by keeping partial assistant output and writing a synthetic cancelled result
for every unresolved tool call.
_Avoid_: Abort, interrupt, stop, kill

**Context strategy**:
An Assistant's declared response to running out of context window: reject the Run (the
default), summarise older history into the Transcript, or drop oldest turns. Part of Policy,
never chosen by a caller.
_Avoid_: Compaction mode, overflow handling, memory policy

**Steering**:
Redirecting a Run that is already in flight by injecting a message that lands after the
current tool batch and before the next LLM call. Distinct from Cancellation, which ends the
Run, and from a new turn, which needs the Run to be finished.
_Avoid_: Interrupt, inject, nudge

**Activity**:
Runtime bookkeeping a caller may observe but did not ask for — which Tool started, which
finished, when compaction ran. Carried in a namespaced channel alongside the response, never
mixed into the assistant's content. Thinking is not Activity: it is model output.
_Avoid_: Event, progress, trace, telemetry
