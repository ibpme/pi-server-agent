import { describe, expect, test } from "bun:test";
import { AssistantNotFoundError, toErrorResponse, type OpenAIErrorEnvelope } from "../src/openai/errors.ts";
import { InvalidRequestError } from "../src/openai/messages.ts";

describe("toErrorResponse", () => {
  test("maps InvalidRequestError to 400 invalid_request_error", async () => {
    const response = toErrorResponse(new InvalidRequestError("bad input"));
    expect(response.status).toBe(400);
    expect(response.headers.get("content-type")).toContain("application/json");
    const body = await response.json();
    expect(body).toEqual({ error: { message: "bad input", type: "invalid_request_error", code: null } });
  });

  test("maps AssistantNotFoundError to 404 with model_not_found code", async () => {
    const response = toErrorResponse(new AssistantNotFoundError("ghost"));
    expect(response.status).toBe(404);
    const body = (await response.json()) as OpenAIErrorEnvelope;
    expect(body.error.type).toBe("invalid_request_error");
    expect(body.error.code).toBe("model_not_found");
    expect(body.error.message).toContain("ghost");
  });

  test("maps an unknown error to a generic 500 without leaking internals", async () => {
    const response = toErrorResponse(new Error("boom: leaked stack trace details"));
    expect(response.status).toBe(500);
    const body = (await response.json()) as OpenAIErrorEnvelope;
    expect(body.error.type).toBe("api_error");
    expect(body.error.message).not.toContain("leaked stack trace");
  });
});
