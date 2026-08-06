import { InvalidRequestError } from "./messages.ts";

/** Thrown when a request's `model` field names no configured Assistant. */
export class AssistantNotFoundError extends Error {
  override readonly name = "AssistantNotFoundError";
  constructor(assistantName: string) {
    super(`Unknown Assistant "${assistantName}"`);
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

/** Builds the OpenAI-shaped `{ error: { message, type, code } }` response for a request failure. */
export function toErrorResponse(error: unknown): Response {
  if (error instanceof AssistantNotFoundError) {
    return jsonResponse(
      { error: { message: error.message, type: "invalid_request_error", code: "model_not_found" } } satisfies OpenAIErrorEnvelope,
      404,
    );
  }
  if (error instanceof InvalidRequestError) {
    return jsonResponse(
      { error: { message: error.message, type: "invalid_request_error", code: null } } satisfies OpenAIErrorEnvelope,
      400,
    );
  }

  console.error("Unhandled error while serving a request:", error);
  return jsonResponse(
    { error: { message: "Internal server error", type: "api_error", code: null } } satisfies OpenAIErrorEnvelope,
    500,
  );
}
