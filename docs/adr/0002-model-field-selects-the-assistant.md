---
status: accepted
---

# The OpenAI `model` field selects the Assistant, not the LLM

A request's `model` names a server-defined Assistant (`"research-assistant"`), which pins the
system prompt, the LLM, and its Tools. It does not name an LLM. This deviates from the literal
reading of a standard OpenAI field, and it is the mechanism that makes "no client-controlled
capabilities" enforceable rather than aspirational: a caller cannot select a model, raise a
thinking level, or reach a Tool the Assistant does not own. It also means `GET /v1/models`
returns the Assistant roster, so a stock OpenAI client's model picker becomes an Assistant
picker with no extension fields anywhere.

## Considered options

- **`model` keeps its literal meaning; an `assistant` extension field selects the policy.**
  Rejected: it hands model choice to the caller and makes Policy the optional part, inverting
  the project's intent.
- **`model` names the Assistant with an opt-in override extension.** Rejected for v1: it
  reintroduces client-controlled capability as a per-Assistant hole. Can be added later behind
  an explicit Policy flag if cost tiering by trusted callers is ever needed.

## Consequences

Reversing this is a breaking wire change for every caller. Callers cannot discover which
underlying LLM served a response unless we choose to report it in a namespaced field.
