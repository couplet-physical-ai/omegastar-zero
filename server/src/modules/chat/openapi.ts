// The chat module's OpenAPI fragment (utoipa's `ChatApi` in crates/omz-chat/src/routes.rs), generated from zod:
// the request bodies are the schemas the routes validate with; the answers get zod schemas for the document.

import { z } from "zod";

import { moduleOpenApi, type OpenApi, OpenApiRegistry } from "../../core/index.ts";
import { ArchivedChannel } from "./channels.ts";
import { type ChatInfo, ChatMessages, ChatRequest, ChatSend, ChatTargetSchema } from "./routes.ts";

const registry = new OpenApiRegistry();

// Zulip defaults two fields via serde, but zod cannot infer them as optional.
// The exact `i64` is a bigint, which the generator would write as a string.
// This schema copy records both facts.
const S_ArchivedChannel = registry.register(
  "ArchivedChannel",
  ArchivedChannel.extend({
    stream_id: z.bigint().openapi({ type: "integer", format: "int64" }),
    description: z.string().optional(),
    invite_only: z.boolean().optional(),
  }),
);

const S_ChatInfo = registry.register(
  "ChatInfo",
  z.object({
    zulip_user_id: z.bigint().openapi({ type: "integer", format: "int64" }),
    realm_name: z.string(),
    email: z.string(),
  }) satisfies z.ZodType<ChatInfo>,
);

const S_ChatMessages = registry.register("ChatMessages", ChatMessages);

const S_ChatRequest = registry.register("ChatRequest", ChatRequest);

/** `ChatResponse`: Zulip's status and JSON body (written by `chatResponse` in routes.ts). */
interface ChatResponse {
  status: number;
  body: Record<string, unknown>;
}

const S_ChatResponse = registry.register(
  "ChatResponse",
  z.object({
    status: z.int().min(0).openapi({ format: "int32" }),
    body: z.custom<Record<string, unknown>>((v) => typeof v === "object" && v !== null).openapi({ type: "object" }),
  }) satisfies z.ZodType<ChatResponse>,
);

const S_ChatTarget = registry.register("ChatTarget", ChatTargetSchema);

const S_ChatSend = registry.register("ChatSend", ChatSend.extend({ to: S_ChatTarget }));

registry.registerPath({
  method: "get",
  path: "/api/v1/chat-channels",
  tags: ["chat"],
  summary: "List Zulip channels available to the caller",
  operationId: "chat.channels",
  responses: {
    "200": { description: "Channel list", content: { "application/json": { schema: S_ChatResponse } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/chat-channels/archived",
  tags: ["chat"],
  summary: "List archived channels, public and private (chat admin); chat.channel_unarchive brings one back",
  operationId: "chat.channels_archived",
  responses: {
    "200": {
      description: "Archived channels, by name",
      content: { "application/json": { schema: z.array(S_ArchivedChannel) } },
    },
  },
});

/** The `{id}` path parameter of the channel operations. */
const ChannelId = z.object({
  id: z.int().openapi({ format: "int64", param: { description: "Zulip channel (stream) id" } }),
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/chat-channels/{id}",
  tags: ["chat"],
  summary:
    "Archive a channel for everyone (chat admin); its messages are kept and chat.channel_unarchive brings it back",
  operationId: "chat.channel_archive",
  request: { params: ChannelId },
  responses: { "204": { description: "Archived" } },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/chat-channels/{id}/unarchive",
  tags: ["chat"],
  summary: "Bring an archived channel back (chat admin)",
  operationId: "chat.channel_unarchive",
  request: { params: ChannelId },
  responses: { "204": { description: "Unarchived" } },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/chat-info",
  tags: ["chat"],
  summary: "Get the caller's chat account",
  operationId: "chat.info",
  responses: {
    "200": { description: "Chat account details", content: { "application/json": { schema: S_ChatInfo } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/chat-messages",
  tags: ["chat"],
  summary: "Read messages matching a Zulip narrow",
  operationId: "chat.messages",
  request: { body: { content: { "application/json": { schema: S_ChatMessages } }, required: true } },
  responses: {
    "200": {
      description: "Messages matching the narrow",
      content: { "application/json": { schema: S_ChatResponse } },
    },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/chat-request",
  tags: ["chat"],
  summary: "Send a request to the caller's Zulip API",
  operationId: "chat.request",
  request: { body: { content: { "application/json": { schema: S_ChatRequest } }, required: true } },
  responses: {
    "200": { description: "Zulip response", content: { "application/json": { schema: S_ChatResponse } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/chat-send",
  tags: ["chat"],
  summary: "Send a Zulip channel or direct message",
  operationId: "chat.send",
  request: { body: { content: { "application/json": { schema: S_ChatSend } }, required: true } },
  responses: {
    "200": { description: "Sent message result", content: { "application/json": { schema: S_ChatResponse } } },
  },
});

/** The module's fragment, as utoipa's `ChatApi::openapi()` wrote it. */
export function openapi(): OpenApi {
  return moduleOpenApi(registry, {
    title: "omz-chat",
    description: "Omegastar Zero Chat module",
    tags: [{ name: "chat", description: "Chat accounts and Zulip access" }],
  });
}
