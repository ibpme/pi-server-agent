import type { Server } from "bun";
import { boot } from "./boot.ts";
import { AssistantNotFoundError, toErrorResponse } from "./openai/errors.ts";
import { InvalidRequestError, toAgentMessages, type OpenAIChatMessage } from "./openai/messages.ts";
import { completeChatCompletion, streamChatCompletion } from "./run.ts";
import type { CreateServerOptions, ResolvedAssistant } from "./types.ts";

interface ChatCompletionsRequestBody {
  model: string;
  messages: OpenAIChatMessage[];
  stream?: boolean;
}

async function parseRequestBody(req: Request): Promise<ChatCompletionsRequestBody> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    throw new InvalidRequestError("Request body must be valid JSON");
  }
  if (typeof body !== "object" || body === null) {
    throw new InvalidRequestError("Request body must be a JSON object");
  }

  const { model, messages, stream } = body as Record<string, unknown>;
  if (typeof model !== "string" || model.length === 0) {
    throw new InvalidRequestError('"model" must be a non-empty string naming an Assistant');
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new InvalidRequestError('"messages" must be a non-empty array');
  }
  if (stream !== undefined && typeof stream !== "boolean") {
    throw new InvalidRequestError('"stream" must be a boolean');
  }

  return { model, messages: messages as OpenAIChatMessage[], stream };
}

function modelsListResponse(assistants: readonly ResolvedAssistant[], createdAt: number): Response {
  return Response.json({
    object: "list",
    data: assistants.map((assistant) => ({ id: assistant.name, object: "model", created: createdAt, owned_by: "pi-server-agent" })),
  });
}

/**
 * `createServer` is this package's library entry: it boots the Assistant roster (registering
 * providers and resolving every Model reference and credential — see `boot.ts`), then serves
 * the OpenAI-compatible surface over `Bun.serve`'s native `routes`. Ephemeral requests only —
 * no `conversation_id`, no persistence (ADR-referenced scope for this milestone).
 */
export async function createServer(options: CreateServerOptions): Promise<Server<undefined>> {
  const { models, assistants } = await boot(options);
  const assistantsByName = new Map(assistants.map((assistant) => [assistant.name, assistant]));
  const bootTime = Math.floor(Date.now() / 1000);

  return Bun.serve({
    port: options.port,
    routes: {
      "/v1/models": {
        GET: () => modelsListResponse(assistants, bootTime),
      },
      "/v1/chat/completions": {
        POST: async (req) => {
          try {
            const body = await parseRequestBody(req);
            const assistant = assistantsByName.get(body.model);
            if (!assistant) {
              throw new AssistantNotFoundError(body.model);
            }

            const agentMessages = toAgentMessages(body.messages);
            if (agentMessages.length === 0 || agentMessages.at(-1)?.role !== "user") {
              throw new InvalidRequestError('The last message in "messages" must have role "user"');
            }

            if (body.stream) {
              const stream = streamChatCompletion(assistant, models, agentMessages);
              return new Response(stream, {
                headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
              });
            }

            const completion = await completeChatCompletion(assistant, models, agentMessages);
            return Response.json(completion);
          } catch (error) {
            return toErrorResponse(error);
          }
        },
      },
    },
    fetch() {
      return new Response("Not Found", { status: 404 });
    },
  });
}
