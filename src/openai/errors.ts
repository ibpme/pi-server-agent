import { InvalidRequestError } from "./messages.ts";

/** Thrown when a request's `model` field names no configured Assistant. */
export class AssistantNotFoundError extends Error {
  override readonly name = "AssistantNotFoundError";
  constructor(assistantName: string) {
    super(`Unknown Assistant "${assistantName}"`);
  }
}

/** Thrown when a request addresses a Conversation (`conversation_id`) but its Principal cannot
 * be resolved from the `Authorization` header. Never thrown for Ephemeral requests. */
export class UnauthorizedError extends Error {
  override readonly name = "UnauthorizedError";
  constructor() {
    super("A valid Authorization: Bearer credential is required to use a conversation_id");
  }
}

/** Thrown when `GET`/`DELETE /v1/conversations/:id` addresses a Conversation that does not
 * exist for the resolved Principal. */
export class ConversationNotFoundError extends Error {
  override readonly name = "ConversationNotFoundError";
  constructor(conversationId: string) {
    super(`No Conversation "${conversationId}" for this Principal`);
  }
}

/** Thrown when a chat request arrives for a Conversation that already has an active Run
 * (issue #4: one Run per Conversation, enforced, with no hidden queueing). */
export class RunInProgressError extends Error {
  override readonly name = "RunInProgressError";
  constructor(conversationId: string) {
    super(`Conversation "${conversationId}" already has a Run in progress`);
  }
}

/** Thrown when `cancel`/`steer` addresses a Conversation with no Run active in this process
 * (issue #4: single-process reach — cancel and steer find a Run only in the process running it,
 * so multi-node deployments need sticky routing by conversation). */
export class RunNotFoundError extends Error {
  override readonly name = "RunNotFoundError";
  constructor(conversationId: string) {
    super(`No active Run for Conversation "${conversationId}" in this process`);
  }
}

/** Thrown when a Run's context strategy (CONTEXT.md: Context strategy) is `"error"` (the
 * default) and the Transcript exceeds the Model's context window. Reports the tokens estimated
 * at the point of rejection and the Model's context window, so the caller can act on it. */
export class ContextLimitError extends Error {
  override readonly name = "ContextLimitError";
  constructor(
    readonly tokens: number,
    readonly limit: number,
  ) {
    super(`Context window exceeded: ~${tokens} tokens over the ${limit}-token limit for this Assistant's model`);
  }
}

export interface OpenAIErrorEnvelope {
  error: {
    message: string;
    type: string;
    code: string | null;
  };
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/**
 * Builds the OpenAI-shaped error envelope and status for a request failure. Exposed separately
 * from `toErrorResponse` so `streamChatCompletion` can send the same envelope as an SSE `data:`
 * line instead of an HTTP response — a `ContextLimitError` (issue #5) can surface mid-stream,
 * after headers are already sent.
 */
export function toErrorEnvelope(error: unknown): { envelope: OpenAIErrorEnvelope; status: number } {
  if (error instanceof AssistantNotFoundError) {
    return { envelope: { error: { message: error.message, type: "invalid_request_error", code: "model_not_found" } }, status: 404 };
  }
  if (error instanceof InvalidRequestError) {
    return { envelope: { error: { message: error.message, type: "invalid_request_error", code: null } }, status: 400 };
  }
  if (error instanceof UnauthorizedError) {
    return { envelope: { error: { message: error.message, type: "invalid_request_error", code: "unauthorized" } }, status: 401 };
  }
  if (error instanceof ConversationNotFoundError) {
    return { envelope: { error: { message: error.message, type: "invalid_request_error", code: "conversation_not_found" } }, status: 404 };
  }
  if (error instanceof RunInProgressError) {
    return { envelope: { error: { message: error.message, type: "invalid_request_error", code: "run_in_progress" } }, status: 409 };
  }
  if (error instanceof RunNotFoundError) {
    return { envelope: { error: { message: error.message, type: "invalid_request_error", code: "run_not_found" } }, status: 404 };
  }
  // OpenAI itself uses this exact code for a Run rejected over context length.
  if (error instanceof ContextLimitError) {
    return { envelope: { error: { message: error.message, type: "invalid_request_error", code: "context_length_exceeded" } }, status: 400 };
  }

  console.error("Unhandled error while serving a request:", error);
  return { envelope: { error: { message: "Internal server error", type: "api_error", code: null } }, status: 500 };
}

/** Builds the OpenAI-shaped `{ error: { message, type, code } }` response for a request failure. */
export function toErrorResponse(error: unknown): Response {
  const { envelope, status } = toErrorEnvelope(error);
  return jsonResponse(envelope, status);
}
