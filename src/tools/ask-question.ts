import { Type } from "typebox";
import { toClientTool } from "./client.ts";

const parameters = Type.Object({
  question: Type.String({ description: "The question to put to the user, in their own language." }),
  options: Type.Optional(Type.Array(Type.String(), { description: "Choices to offer. Omit entirely for a free-text answer." })),
});

/**
 * The worked example for client-executed Tools (ADR-0006), and this milestone's
 * documentation-and-test example — not wired into any Assistant's Policy by default.
 *
 * The Assistant owns the schema; the client owns the rendering. The server sends only question
 * text and an optional option list, never markup: picking a modal, an inline card or a plain
 * prompt is the client's decision. The answer comes back as an OpenAI `role: "tool"` message
 * whose `content` is the chosen option's literal string (not an index) or the free text, and
 * whose `tool_call_id` must be the id the server itself issued.
 *
 * A user who dismisses the question still owes a result — the Run cannot resume without one.
 * The convention is a normal error result, so the model sees a declined tool call and can adapt:
 * `{ "role": "tool", "tool_call_id": "...", "content": "User dismissed the question without
 * answering.", "x_is_error": true }`.
 */
export const askQuestionTool = toClientTool({
  name: "ask_question",
  label: "Ask the user",
  description:
    "Ask the user a question and wait for their answer. Use when a decision is genuinely the user's to make and cannot be resolved from the conversation so far.",
  parameters,
});
