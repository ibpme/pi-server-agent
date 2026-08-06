import type { Message } from "@earendil-works/pi-ai";
import type { Server } from "bun";
import { staticKeyAuthenticator } from "./auth/principal.ts";
import { boot } from "./boot.ts";
import { createMemoryConversationStore } from "./conversations/memory-store.ts";
import type { ConversationStore } from "./conversations/store.ts";
import { AssistantNotFoundError, ConversationNotFoundError, UnauthorizedError, toErrorResponse } from "./openai/errors.ts";
import { InvalidRequestError, toAgentMessages, type OpenAIChatMessage } from "./openai/messages.ts";
import { completeChatCompletion, streamChatCompletion } from "./run.ts";
import type { Authenticator, CreateServerOptions, Principal, ResolvedAssistant } from "./types.ts";

interface ChatCompletionsRequestBody {
  model: string;
  messages: OpenAIChatMessage[];
  stream?: boolean;
  /** When present, addresses a persisted Conversation instead of an Ephemeral request. */
  conversation_id?: string;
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

  const { model, messages, stream, conversation_id: conversationId } = body as Record<string, unknown>;
  if (typeof model !== "string" || model.length === 0) {
    throw new InvalidRequestError('"model" must be a non-empty string naming an Assistant');
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new InvalidRequestError('"messages" must be a non-empty array');
  }
  if (stream !== undefined && typeof stream !== "boolean") {
    throw new InvalidRequestError('"stream" must be a boolean');
  }
  if (conversationId !== undefined && (typeof conversationId !== "string" || conversationId.length === 0)) {
    throw new InvalidRequestError('"conversation_id" must be a non-empty string');
  }

  return { model, messages: messages as OpenAIChatMessage[], stream, conversation_id: conversationId };
}

function modelsListResponse(assistants: readonly ResolvedAssistant[], createdAt: number): Response {
  return Response.json({
    object: "list",
    data: assistants.map((assistant) => ({ id: assistant.name, object: "model", created: createdAt, owned_by: "pi-server-agent" })),
  });
}

/** Resolves the Principal for a Conversation request. Never called for Ephemeral requests. */
async function requirePrincipal(authenticate: Authenticator, req: Request): Promise<Principal> {
  const principal = await authenticate(req);
  if (!principal) {
    throw new UnauthorizedError();
  }
  return principal;
}

/**
 * `createServer` is this package's library entry: it boots the Assistant roster (registering
 * providers and resolving every Model reference and credential — see `boot.ts`), then serves
 * the OpenAI-compatible surface over `Bun.serve`'s native `routes`.
 *
 * A request with no `conversation_id` is Ephemeral: its `messages` array is honoured verbatim
 * and nothing is persisted. A request with `conversation_id` addresses a persisted Conversation
 * scoped to the caller's Principal (resolved via `authenticate`): only the trailing user turn is
 * appended to the stored Transcript, the rest of `messages` is ignored (ADR-0003).
 */
export async function createServer(options: CreateServerOptions): Promise<Server<undefined>> {
  const { models, assistants } = await boot(options);
  const assistantsByName = new Map(assistants.map((assistant) => [assistant.name, assistant]));
  const bootTime = Math.floor(Date.now() / 1000);
  const conversationStore: ConversationStore = options.conversationStore ?? createMemoryConversationStore();
  const authenticate: Authenticator = options.authenticate ?? staticKeyAuthenticator();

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

            const lastRawMessage = body.messages.at(-1);
            if (!lastRawMessage || lastRawMessage.role !== "user") {
              throw new InvalidRequestError('The last message in "messages" must have role "user"');
            }

            let history: Message[] = [];
            let conversation: { principal: Principal; id: string } | undefined;
            const promptMessages = body.conversation_id !== undefined ? toAgentMessages([lastRawMessage]) : toAgentMessages(body.messages);

            if (body.conversation_id !== undefined) {
              const principal = await requirePrincipal(authenticate, req);
              conversation = { principal, id: body.conversation_id };
              history = (await conversationStore.load(principal, conversation.id)) ?? [];
            }

            if (body.stream) {
              const stream = streamChatCompletion(
                assistant,
                models,
                promptMessages,
                history,
                conversation ? (newMessages) => conversationStore.append(conversation.principal, conversation.id, newMessages) : undefined,
              );
              return new Response(stream, {
                headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
              });
            }

            const { completion, newMessages } = await completeChatCompletion(assistant, models, promptMessages, history);
            if (conversation) {
              await conversationStore.append(conversation.principal, conversation.id, newMessages);
            }
            return Response.json(completion);
          } catch (error) {
            return toErrorResponse(error);
          }
        },
      },
      "/v1/conversations/:id": {
        GET: async (req) => {
          try {
            const principal = await requirePrincipal(authenticate, req);
            const messages = await conversationStore.load(principal, req.params.id);
            if (!messages) {
              throw new ConversationNotFoundError(req.params.id);
            }
            return Response.json({ id: req.params.id, object: "conversation", messages });
          } catch (error) {
            return toErrorResponse(error);
          }
        },
        DELETE: async (req) => {
          try {
            const principal = await requirePrincipal(authenticate, req);
            const existed = await conversationStore.delete(principal, req.params.id);
            if (!existed) {
              throw new ConversationNotFoundError(req.params.id);
            }
            return new Response(null, { status: 204 });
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
