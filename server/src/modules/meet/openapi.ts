//! The meet module's OpenAPI fragment, generated from zod: the request schemas are the `model.ts` ones as they
//! validate; the answers, TypeScript interfaces in `model.ts`, get zod schemas for the document only.

import { z } from "zod";

import { moduleOpenApi, type OpenApi, OpenApiRegistry } from "../../core/index.ts";
import {
  EnableRequest,
  InviteRequest,
  type Invited as InvitedT,
  type JoinLink as JoinLinkT,
  ListParams,
  type MeetStatus as MeetStatusT,
  type Room as RoomT,
  RoomCreate,
  RoomFilterSchema,
  type RoomCreated as RoomCreatedT,
  type RoomPage as RoomPageT,
  RoomUpdate,
} from "./model.ts";

/** `T` with the plain `Option` fields `K` (always written, `null` when unset), which utoipa lists as not required. */
type Doc<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;

const registry = new OpenApiRegistry();

const EnableRequestRef = registry.register("EnableRequest", EnableRequest);
// Both lists are `#[serde(default)]`; utoipa wrote no `default` for them, so the document gets a copy without it.
const InviteRequestRef = registry.register(
  "InviteRequest",
  InviteRequest.extend({
    emails: z.array(z.string()).optional().describe(InviteRequest.shape.emails.description ?? ""),
    people: z.array(z.uuid()).optional().describe(InviteRequest.shape.people.description ?? ""),
  }),
);

const Invited = registry.register(
  "Invited",
  z.object({
    link: z.string().describe("The link to share."),
    notified: z.array(z.uuid()).describe("People who got a notification."),
    share_with: z.array(z.string()).describe("Addresses with no account here: send them the link yourself."),
  }) satisfies z.ZodType<InvitedT>,
);

const JoinLink = registry.register(
  "JoinLink",
  z
    .object({
      url: z.string().describe("Opens the call as the caller. It carries their token: do not share it."),
      room: z.string(),
      moderator: z.boolean(),
      expires_at: z.iso.datetime(),
    })
    .describe("A personal link into the call.") satisfies z.ZodType<JoinLinkT>,
);

const ServiceState = registry.register(
  "ServiceState",
  z
    .enum(["missing", "stopped", "starting", "ready", "unknown"])
    .describe("The meeting service as the runtime sees it."),
);

const MeetStatus = registry.register(
  "MeetStatus",
  z.object({
    enabled: z.boolean(),
    service: ServiceState,
    web: z.boolean().describe("The web app answers."),
    bridge: z.boolean().describe("The video bridge reports healthy."),
    media_port: z
      .int()
      .min(0)
      .openapi({ format: "int32" })
      .describe("The UDP port media uses; it must be open to the server."),
    turn: z.boolean(),
    advertise_ips: z.array(z.string()),
    advice: z.array(z.string()).describe("Firewall advice, for admins."),
    conferences: z.int().min(0).nullish().openapi({ format: "int64" }),
    domain: z.string().nullish(),
    participants: z.int().min(0).nullish().openapi({ format: "int64" }),
    url: z.string().nullish().describe("`https://meet.<domain>` while on."),
  }) satisfies z.ZodType<Doc<MeetStatusT, "conferences" | "domain" | "participants" | "url">>,
);

const RoomStatus = registry.register(
  "RoomStatus",
  z
    .enum(["open", "scheduled", "live", "ended"])
    .describe("Whether a room is in use, waits for its time, or is over."),
);

const RoomShape = z.object({
  id: z.uuid(),
  slug: z.string().describe("The Jitsi room name."),
  title: z.string(),
  created_by: z.uuid(),
  guests_allowed: z
    .boolean()
    .describe("Whether people without an account may join from the link, once someone signed in is in the call."),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
  status: RoomStatus,
  ends_at: z.iso.datetime().nullish(),
  link: z
    .string()
    .nullish()
    .describe(
      "The link to share, `https://<domain>/meet/<slug>`: signed-in people join as themselves, others as guests.\n" +
        "Null while meetings are off.",
    ),
  participants: z
    .int()
    .min(0)
    .nullish()
    .openapi({ format: "int32" })
    .describe("People in the call now; null when the meeting service cannot be asked."),
  starts_at: z.iso.datetime().nullish(),
});

const Room = registry.register(
  "Room",
  RoomShape.describe("A meeting room.") satisfies z.ZodType<
    Doc<RoomT, "ends_at" | "link" | "participants" | "starts_at">
  >,
);

const RoomCreateRef = registry.register("RoomCreate", RoomCreate);

// model.ts names it with `.openapi("RoomFilter")`, so `ListParams.status` is a `$ref` to it.
registry.register("RoomFilter", RoomFilterSchema);

const RoomCreated = registry.register(
  "RoomCreated",
  Room.and(
    z.object({
      chat_posted: z.boolean().nullish().describe("Null without `chat_channel`."),
    }),
  ).describe("The new room, and whether its link reached chat.") satisfies z.ZodType<
    Doc<RoomCreatedT, "ends_at" | "link" | "participants" | "starts_at" | "chat_posted">
  >,
);

const RoomPage = registry.register(
  "RoomPage",
  z.object({ items: z.array(Room), next_cursor: z.string().nullish() }) satisfies z.ZodType<
    Omit<RoomPageT, "items" | "next_cursor"> & {
      items: Doc<RoomT, "ends_at" | "link" | "participants" | "starts_at">[];
      next_cursor?: string | null;
    }
  >,
);

const RoomUpdateRef = registry.register("RoomUpdate", RoomUpdate);

/** The `{id}` path parameter of the room operations that take a room id. */
const RoomId = z.object({ id: z.uuid().openapi({ param: { description: "Room id" } }) });

const json = <S extends z.ZodType>(schema: S) => ({ "application/json": { schema } });

registry.registerPath({
  method: "post",
  path: "/api/v1/meet/disable",
  tags: ["meet"],
  summary: "Turn meetings off",
  description: "Stops the meeting service and removes `meet.<domain>`. Room records stay.",
  operationId: "meet.disable",
  "x-omz-destructive": true,
  responses: { "200": { description: "The status", content: json(MeetStatus) } },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/meet/enable",
  tags: ["meet"],
  summary: "Turn meetings on",
  description:
    "Starts the meeting service at `meet.<domain>` and points chat's video call button at it. Needs a domain.\n" +
    "Can take a few minutes the first time, while the images download.",
  operationId: "meet.enable",
  request: { body: { content: json(EnableRequestRef), required: true } },
  responses: { "200": { description: "The status", content: json(MeetStatus) } },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/meet/rooms",
  tags: ["meet"],
  summary: "List rooms",
  description: "Rooms everyone here can see, newest first. `status=live` lists rooms with people in them now.",
  operationId: "meet.rooms_list",
  request: { query: ListParams },
  responses: { "200": { description: "A page of rooms", content: json(RoomPage) } },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/meet/rooms",
  tags: ["meet"],
  summary: "Create a room",
  description:
    "The call itself starts when the first signed-in person joins. With `chat_channel`, the link is posted there as you.",
  operationId: "meet.rooms_create",
  request: { body: { content: json(RoomCreateRef), required: true } },
  responses: { "201": { description: "The room", content: json(RoomCreated) } },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/meet/rooms/{id}",
  tags: ["meet"],
  summary: "Get a room",
  operationId: "meet.rooms_get",
  request: { params: RoomId },
  responses: { "200": { description: "The room", content: json(Room) } },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/meet/rooms/{id}",
  tags: ["meet"],
  summary: "Delete a room",
  description: "Links to it stop working; a call in progress goes on until people leave.",
  operationId: "meet.rooms_delete",
  request: { params: RoomId },
  responses: { "204": { description: "Deleted" } },
});

registry.registerPath({
  method: "patch",
  path: "/api/v1/meet/rooms/{id}",
  tags: ["meet"],
  summary: "Update a room",
  description:
    "Change the title, the schedule or whether guests may join. Only whoever made the room, or an admin.",
  operationId: "meet.rooms_update",
  request: { params: RoomId, body: { content: json(RoomUpdateRef), required: true } },
  responses: { "200": { description: "The room", content: json(Room) } },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/meet/rooms/{id}/invite",
  tags: ["meet"],
  summary: "Invite people",
  description: "Notifies people with an account here and returns the link to send everyone else.",
  operationId: "meet.invite",
  request: { params: RoomId, body: { content: json(InviteRequestRef), required: true } },
  responses: { "200": { description: "Who was told", content: json(Invited) } },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/meet/rooms/{id}/join",
  tags: ["meet"],
  summary: "Join a room",
  description:
    "A personal link into the call, valid for an hour, that names you. Whoever made the room joins as moderator.\n" +
    "Open it yourself; do not share it. Takes a room id, or a room name such as the end of a chat call link.",
  operationId: "meet.join",
  request: { params: z.object({ id: z.string().openapi({ param: { description: "Room id or room name" } }) }) },
  responses: { "200": { description: "Your link", content: json(JoinLink) } },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/meet/status",
  tags: ["meet"],
  summary: "Meeting service status",
  description:
    "Whether meetings are on, the health of the web app and the video bridge, calls in progress and firewall advice.",
  operationId: "meet.status",
  responses: { "200": { description: "The status", content: json(MeetStatus) } },
});

/** The module's fragment (utoipa's `#[openapi]` of crates/omz-meet), with `info.version` the server's. */
export function openapi(): OpenApi {
  return moduleOpenApi(registry, {
    title: "omz-meet",
    description: "Omegastar Zero Meetings module: video calls on the bundled Jitsi Meet",
    tags: [{ name: "meet", description: "Video meetings on the bundled Jitsi Meet" }],
  });
}
