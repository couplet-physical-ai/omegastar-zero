//! The notify module's OpenAPI fragment, generated from zod: the request schemas are the ones the handlers
//! validate with (model.ts, handlers.ts, service.ts), registered as they are; the answers, TypeScript
//! interfaces in the module, get zod schemas for the document only.

import { z } from "zod";

import {
  bool,
  datetime,
  i64,
  i64Exact,
  moduleOpenApi,
  type OpenApi,
  OpenApiRegistry,
  string,
  u16,
  uuid,
  VERSION,
} from "../../core/index.ts";
import type { ApnsView as ApnsViewT } from "./apns.ts";
import {
  ApnsInputSchema,
  type DeviceList as DeviceListT,
  type InboxPage as InboxPageT,
  ReadInputSchema,
  RegisterDeviceSchema,
  type TestResult as TestResultT,
  type Unread as UnreadT,
} from "./handlers.ts";
import {
  Category as CategoryV,
  type ChatTarget as ChatTargetT,
  type Device as DeviceT,
  EnvironmentSchema,
  type InboxItem as InboxItemT,
  InboxQuerySchema,
  KINDS,
  type PersonRef as PersonRefT,
  PlatformSchema,
  PreferencesSchema,
  QuietHoursSchema,
} from "./model.ts";
import { Delivery as DeliveryV, type DeviceResult as DeviceResultT } from "./send.ts";
import { SendInputSchema, type Sent as SentT, type SentItem as SentItemT } from "./service.ts";

const registry = new OpenApiRegistry();

/**
 * Makes plain `Option` fields `K` optional.
 * Serde writes `None` as `null`; utoipa marks these fields as not required.
 */
type Documented<T, K extends keyof T> = Omit<T, K> & { [P in K]?: T[P] | undefined };

type DeviceDoc = Documented<DeviceT, "name">;
type DeviceResultDoc = Documented<DeviceResultT, "name" | "reason" | "status">;
/** `actor` is left out when there is none (`skip_serializing_if`), but utoipa documented it as nullable. */
type InboxItemDoc = Documented<Omit<InboxItemT, "actor">, "read_at" | "subtitle"> & {
  actor?: PersonRefT | null | undefined;
};

/** utoipa's `serde_json::Value` field: an object of any shape. */
const anyObject = (): z.ZodType<Record<string, unknown>> =>
  z.custom<Record<string, unknown>>((v) => typeof v === "object" && v !== null).openapi({ type: "object" });

/** A Rust `i64` read exactly (`bigint`), which utoipa wrote as an int64 integer. */
const INT64 = { type: "integer", format: "int64" } as const;

// Enums and request schemas, as the handlers validate them.

const Environment = registry.register("Environment", EnvironmentSchema);
const Platform = registry.register("Platform", PlatformSchema);
const QuietHours = registry.register("QuietHours", QuietHoursSchema);
// utoipa wrote `Option<QuietHours>` as `oneOf` a `$ref` or null, with the container default's `None`.
const Preferences = registry.register(
  "Preferences",
  PreferencesSchema.extend({
    quiet_hours: z.union([QuietHours, z.null()]).openapi({ default: null }).optional(),
  }).describe("Which kinds may push to the person's devices. The inbox always gets every notification."),
);
const ApnsInput = registry.register("ApnsInput", ApnsInputSchema);
// `#[serde(default)]` fields: utoipa wrote no `default` for them, so the document sees them as plain optional.
const ReadInput = registry.register(
  "ReadInput",
  ReadInputSchema.extend({ all: bool().optional().describe("Mark every notification read.") }),
);
const RegisterDevice = registry.register("RegisterDevice", RegisterDeviceSchema);
const SendInput = registry.register("SendInput", SendInputSchema.extend({ body: string().optional() }));

registry.register(
  "Kind",
  z.enum(KINDS).describe("What a notification is about. Each kind maps to one preference switch."),
);

registry.register(
  "Category",
  z
    .enum([CategoryV.ChatMessage, CategoryV.ConnectionRequest, CategoryV.Generic])
    .describe("The iOS notification category, which decides the actions a banner offers."),
);

const Delivery = registry.register(
  "Delivery",
  z
    .enum([DeliveryV.Sent, DeliveryV.Removed, DeliveryV.Failed, DeliveryV.NotConfigured])
    .describe("What happened to one device."),
);

// Answers.

registry.register(
  "ChatTarget",
  z
    .union([
      z.object({ stream_id: i64Exact().openapi(INT64), topic: z.string(), type: z.enum(["stream"]) }),
      z.object({
        recipients: z.array(z.string()).describe("Chat addresses of the other people in the conversation."),
        user_ids: z.array(i64Exact().openapi(INT64)).describe("Chat user ids of the other people in the conversation."),
        type: z.enum(["private"]),
      }),
    ])
    .describe(
      "Where a chat notification points, so the app can reply without opening the conversation.",
    ) satisfies z.ZodType<ChatTargetT>,
);

const ApnsView = registry.register(
  "ApnsView",
  z
    .object({
      team_id: z.string(),
      key_id: z.string(),
      bundle_id: z.string(),
      environment: Environment,
      configured: z.boolean().describe("Whether a team id, key id and key are all set."),
    })
    .describe(
      "The Apple push configuration as admins see it; the key never leaves the server.",
    ) satisfies z.ZodType<ApnsViewT>,
);

const Device = registry.register(
  "Device",
  z
    .object({
      id: uuid(),
      platform: Platform,
      token: z.string().describe("The APNs device token, hex."),
      bundle_id: z.string(),
      environment: Environment,
      created_at: datetime(),
      updated_at: datetime(),
      name: z.string().nullish(),
    })
    .describe("A phone that receives the person's push notifications.") satisfies z.ZodType<DeviceDoc>,
);

const DeviceList = registry.register(
  "DeviceList",
  z.object({ items: z.array(Device), next_cursor: z.string().nullish() }) satisfies z.ZodType<
    Documented<Omit<DeviceListT, "items"> & { items: DeviceDoc[] }, "next_cursor">
  >,
);

const DeviceResult = registry.register(
  "DeviceResult",
  z.object({
    device_id: uuid(),
    result: Delivery,
    name: z.string().nullish(),
    reason: z.string().nullish().describe("Apple's reason, such as `BadDeviceToken`."),
    status: u16().nullish().describe("Apple's HTTP status, when it answered."),
  }) satisfies z.ZodType<DeviceResultDoc>,
);

const PersonRef = registry.register(
  "PersonRef",
  z
    .object({ id: uuid(), email: z.string(), name: z.string() })
    .describe("The person behind a notification.") satisfies z.ZodType<PersonRefT>,
);

const InboxItem = registry.register(
  "InboxItem",
  z
    .object({
      id: uuid(),
      kind: z.string().describe("The notification kind, such as `chat.mention`."),
      title: z.string(),
      body: z.string(),
      url: z.string(),
      data: anyObject().describe("Extra fields, such as `request_id` for connection requests."),
      created_at: datetime(),
      actor: z.union([PersonRef, z.null()]).optional(),
      read_at: datetime().nullish(),
      subtitle: z.string().nullish(),
    })
    .describe("One row of a person's notification inbox.") satisfies z.ZodType<InboxItemDoc>,
);

const InboxPage = registry.register(
  "InboxPage",
  z.object({
    items: z.array(InboxItem),
    unread_count: i64(),
    next_cursor: z.string().nullish(),
  }) satisfies z.ZodType<Documented<Omit<InboxPageT, "items"> & { items: InboxItemDoc[] }, "next_cursor">>,
);

const SentItem = registry.register(
  "SentItem",
  z.object({ person_id: uuid(), id: uuid() }).describe("One inbox row written.") satisfies z.ZodType<SentItemT>,
);

const Sent = registry.register(
  "Sent",
  z.object({
    items: z.array(SentItem).describe("The inbox rows written; empty while notifications are off."),
  }) satisfies z.ZodType<SentT>,
);

const TestResult = registry.register(
  "TestResult",
  z.object({
    inbox_id: uuid().describe("The test notification's inbox id."),
    devices: z.array(DeviceResult).describe("One entry per registered device; empty when you have none."),
  }) satisfies z.ZodType<Omit<TestResultT, "devices"> & { devices: DeviceResultDoc[] }>,
);

const Unread = registry.register("Unread", z.object({ unread_count: i64() }) satisfies z.ZodType<UnreadT>);

// Operations.

const TAGS = ["notify"];
const json = <S extends z.ZodType>(schema: S) => ({ "application/json": { schema } });

registry.registerPath({
  method: "get",
  path: "/api/v1/notify/apns",
  tags: TAGS,
  summary: "Show the Apple push setup of this server",
  operationId: "notify.apns_get",
  responses: { "200": { description: "The Apple push setup", content: json(ApnsView) } },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/notify/apns",
  tags: TAGS,
  summary: "Set up Apple push delivery with your team id, key id, bundle id and .p8 key",
  operationId: "notify.apns_set",
  request: { body: { content: json(ApnsInput), required: true } },
  responses: {
    "200": { description: "The Apple push setup", content: json(ApnsView) },
    "400": { description: "The key is not an Apple .p8 key" },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/notify/apns",
  tags: TAGS,
  summary: "Remove the Apple push setup and key; pushes stop, the inbox keeps working",
  operationId: "notify.apns_clear",
  responses: { "204": { description: "Removed" } },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/notify/devices",
  tags: TAGS,
  summary: "List the phones that receive your push notifications",
  operationId: "notify.device_list",
  responses: { "200": { description: "Your devices", content: json(DeviceList) } },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/notify/devices",
  tags: TAGS,
  summary: "Register this phone for push notifications; registering a known token moves it to you",
  operationId: "notify.device_register",
  request: { body: { content: json(RegisterDevice), required: true } },
  responses: { "200": { description: "The registered device", content: json(Device) } },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/notify/devices/{id}",
  tags: TAGS,
  summary: "Stop push notifications to one of your phones, for example on sign-out",
  operationId: "notify.device_remove",
  request: { params: z.object({ id: uuid().openapi({ param: { description: "Device id" } }) }) },
  responses: {
    "204": { description: "Removed" },
    "404": { description: "No such device of yours" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/notify/events",
  tags: TAGS,
  summary: "Stream your new notifications and unread count as server-sent events",
  operationId: "notify.events",
  responses: {
    "200": {
      description:
        "`notification` events carry an inbox item, `unread` events `{unread_count}`; the first event is the current unread count",
      content: { "text/event-stream": { schema: InboxItem } },
    },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/notify/inbox",
  tags: TAGS,
  summary: "List your notifications, newest first, with the unread count",
  operationId: "notify.inbox",
  request: { query: InboxQuerySchema },
  responses: { "200": { description: "A page of notifications", content: json(InboxPage) } },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/notify/inbox/read",
  tags: TAGS,
  summary: "Mark some or all of your notifications read",
  operationId: "notify.inbox_read",
  request: { body: { content: json(ReadInput), required: true } },
  responses: { "200": { description: "The unread count after marking", content: json(Unread) } },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/notify/preferences",
  tags: TAGS,
  summary: "Show which notification kinds push to your phones, and your quiet hours",
  operationId: "notify.preferences_get",
  responses: { "200": { description: "Your preferences", content: json(Preferences) } },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/notify/preferences",
  tags: TAGS,
  summary: "Choose which notification kinds push to your phones, and set quiet hours",
  operationId: "notify.preferences_set",
  request: { body: { content: json(Preferences), required: true } },
  responses: { "200": { description: "Your preferences", content: json(Preferences) } },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/notify/send",
  tags: TAGS,
  summary: "Send a notification to people's inboxes and phones (notify:send, which service modules hold)",
  operationId: "notify.send",
  request: { body: { content: json(SendInput), required: true } },
  responses: { "200": { description: "The inbox rows written", content: json(Sent) } },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/notify/test",
  tags: TAGS,
  summary: "Send a test notification to your inbox and phones and report each phone's result",
  operationId: "notify.test",
  responses: { "200": { description: "Per-device results", content: json(TestResult) } },
});

/** The module's fragment, with `info.version` the server's (utoipa wrote the crate version). */
export function openapi(): OpenApi {
  return moduleOpenApi(registry, {
    title: "omz-notify",
    version: VERSION,
    description: "Omegastar Zero Notifications module: inbox, live events and Apple push delivery",
    tags: [{ name: "notify", description: "Your notification inbox, devices and push preferences" }],
  });
}
