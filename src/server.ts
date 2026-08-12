import type { Message } from "@earendil-works/pi-ai";
import type { Server } from "bun";
import { staticKeyAuthenticator } from "./auth/principal.ts";
import { boot } from "./boot.ts";
import { createMemoryConversationStore } from "./conversations/memory-store.ts";
import type { ConversationRef, ConversationStore } from "./conversations/store.ts";
import { AssistantNotFoundError, ConversationNotFoundError, RunNotFoundError, UnauthorizedError, toErrorResponse } from "./openai/errors.ts";
import { InvalidRequestError, toAgentMessages, toToolResultMessages, trailingToolMessages, type OpenAIChatMessage } from "./openai/messages.ts";
import { completeChatCompletion, streamChatCompletion, type RunControl } from "./run.ts";
import { createLiveRunRegistry } from "./run-registry.ts";
import { clientExecutedToolNames, findUnresolvedToolCalls, toAbandonedToolResults } from "./tools/client.ts";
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

/** Body for `POST /v1/conversations/:id/steer` — a plain-text redirect (CONTEXT.md: Steering).
 * Not OpenAI-shaped: Steering has no OpenAI equivalent. */
async function parseSteerRequestBody(req: Request): Promise<string> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    throw new InvalidRequestError("Request body must be valid JSON");
  }
  if (typeof body !== "object" || body === null || typeof (body as Record<string, unknown>).content !== "string") {
    throw new InvalidRequestError('Request body must be a JSON object with a string "content" field');
  }
  const content = (body as Record<string, unknown>).content as string;
  if (content.length === 0) {
    throw new InvalidRequestError('"content" must not be empty');
  }
  return content;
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
  const runRegistry = createLiveRunRegistry();

  return Bun.serve({
    port: options.port,
    routes: {
      "/v1/models": {
        GET: () => modelsListResponse(assistants, bootTime),
      },
      "/v1/chat/completions": {
        POST: async (req) => {
          let conversation: ConversationRef | undefined;
          try {
            const body = await parseRequestBody(req);
            const assistant = assistantsByName.get(body.model);
            if (!assistant) {
              throw new AssistantNotFoundError(body.model);
            }

            const lastRawMessage = body.messages.at(-1);
            if (!lastRawMessage) {
              throw new InvalidRequestError('"messages" must be a non-empty array');
            }
            // A trailing `role: "tool"` message answers a pending client-executed Tool call
            // (ADR-0006) instead of opening a new turn. The *trailing* run is what counts, as
            // everywhere else: a caller that sends a tool result and then a user message on top
            // of it has moved on, so the answer is dropped and the pending call is treated as
            // abandoned — the same outcome as sending the user turn alone.
            const isToolResume = lastRawMessage.role === "tool";
            if (!isToolResume && lastRawMessage.role !== "user") {
              throw new InvalidRequestError('The last message in "messages" must have role "user" or role "tool"');
            }
            if (isToolResume && body.conversation_id === undefined) {
              throw new InvalidRequestError('A "tool" message requires a "conversation_id" — an Ephemeral request has no pending Tool call to answer');
            }

            let transcript: Message[] = [];
            // The client's answers, or the synthetic results written for a call it abandoned.
            // Appended to the seeded Transcript and persisted alongside the Run's own output.
            let resumeResults: Message[] = [];
            let promptMessages: Message[] = [];

            if (body.conversation_id !== undefined) {
              const principal = await requirePrincipal(authenticate, req);
              conversation = { principal, conversationId: body.conversation_id };
              // Reserved synchronously, before any further `await`, so two concurrent requests
              // for the same Conversation can never both pass this check (issue #4: one Run per
              // Conversation, enforced, with no hidden queueing). Once reserved, ownership of the
              // slot passes to `run.ts` (`runControl.onSettled` always releases it) — except for
              // this one window, which can still throw before `run.ts` ever takes over (loading
              // the Transcript, and validating the request against it), so it must release the
              // reservation itself on failure.
              runRegistry.reserve(conversation);
              try {
                transcript = (await conversationStore.load(conversation)) ?? [];
                const unresolved = findUnresolvedToolCalls(transcript);
                const clientToolNames = clientExecutedToolNames(assistant.tools);
                const answerable = unresolved.filter((call) => clientToolNames.has(call.name));

                if (isToolResume) {
                  // Anything unresolved that this Assistant does not defer to the client cannot
                  // be answered by it — close those out synthetically so the resumed Transcript
                  // is still provider-valid (ADR-0003).
                  resumeResults = [
                    ...toToolResultMessages(trailingToolMessages(body.messages), answerable),
                    ...toAbandonedToolResults(unresolved.filter((call) => !clientToolNames.has(call.name))),
                  ];
                } else {
                  // A fresh user turn while a call is outstanding: the caller walked away from
                  // the question. Close every open call, then run the turn normally.
                  resumeResults = toAbandonedToolResults(unresolved);
                  promptMessages = toAgentMessages([lastRawMessage]);
                }
              } catch (setupError) {
                runRegistry.release(conversation);
                throw setupError;
              }
            } else {
              promptMessages = toAgentMessages(body.messages);
            }

            // Narrowed once, outside any closure, so `onAgentReady`/`onSettled`/`append` below
            // close over a Conversation TypeScript already knows is defined — no `!` needed.
            const activeConversation = conversation;
            const runControl: RunControl = activeConversation
              ? {
                  signal: req.signal,
                  onAgentReady: (agent) => runRegistry.resolve(activeConversation, agent),
                  onSettled: () => runRegistry.release(activeConversation),
                }
              : { signal: req.signal };

            if (body.stream) {
              const stream = streamChatCompletion(
                assistant,
                models,
                promptMessages,
                transcript,
                activeConversation ? (newMessages) => conversationStore.append(activeConversation, newMessages) : undefined,
                runControl,
                resumeResults,
              );
              return new Response(stream, {
                headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
              });
            }

            const { completion, newMessages } = await completeChatCompletion(assistant, models, promptMessages, transcript, runControl, resumeResults);
            if (conversation) {
              await conversationStore.append(conversation, newMessages);
            }
            return Response.json(completion);
          } catch (error) {
            return toErrorResponse(error);
          }
        },
      },
      "/v1/conversations/:id/cancel": {
        POST: async (req) => {
          try {
            const principal = await requirePrincipal(authenticate, req);
            const conversation = { principal, conversationId: req.params.id };
            const agent = runRegistry.get(conversation);
            if (!agent) {
              throw new RunNotFoundError(req.params.id);
            }
            agent.abort();
            return new Response(null, { status: 204 });
          } catch (error) {
            return toErrorResponse(error);
          }
        },
      },
      "/v1/conversations/:id/steer": {
        POST: async (req) => {
          try {
            const principal = await requirePrincipal(authenticate, req);
            const conversation = { principal, conversationId: req.params.id };
            const agent = runRegistry.get(conversation);
            if (!agent) {
              throw new RunNotFoundError(req.params.id);
            }
            const content = await parseSteerRequestBody(req);
            agent.steer({ role: "user", content, timestamp: Date.now() });
            return new Response(null, { status: 202 });
          } catch (error) {
            return toErrorResponse(error);
          }
        },
      },
      "/v1/conversations/:id": {
        GET: async (req) => {
          try {
            const principal = await requirePrincipal(authenticate, req);
            const messages = await conversationStore.load({ principal, conversationId: req.params.id });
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
            const existed = await conversationStore.delete({ principal, conversationId: req.params.id });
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
