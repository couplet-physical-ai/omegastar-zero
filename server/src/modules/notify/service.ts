// `notify.send`: notifications from service modules, and from anyone else who holds `notify:send`.

import type { Context } from "hono";
import { z } from "zod";

import {
  actorOf,
  type AppState,
  json,
  jsonBody,
  OmzError,
  type OmzEnv,
  serde,
  sortKeys,
  string,
  uuid,
  value as jsonValueType,
} from "../../core/index.ts";
import { isJsonObject, Kind, type Notification, newNotification } from "./model.ts";
import { send } from "./send.ts";

/** The permission behind `notify.send`. Service modules hold it; admins hold every permission. */
export const SEND = "notify:send";
const MAX_RECIPIENTS = 100;

/** `SendInput`: `#[serde(deny_unknown_fields)]`; `subtitle`, `body`, `actor`, `thread` and `data` are `#[serde(default)]`. */
export const SendInputSchema = serde(
  z.strictObject({
    to: z.array(uuid()).describe("Ids of the people to notify, at most 100."),
    title: string(),
    subtitle: string().nullish(),
    body: string().default(""),
    url: string().describe("App path the notification opens, such as `/p/hello.greetings`."),
    actor: uuid().nullish().describe("The person who caused it."),
    thread: string().nullish().describe("Groups banners on the device."),
    // `serde_json::Value`, which utoipa wrote as an object.
    data: serde(jsonValueType(), { default: true }).meta({
      type: "object",
      description: "Extra fields for the app, sent as `omz.data`; the server adds `sender`, the caller's id.",
    }),
  }),
  { name: "SendInput" },
);

/** One inbox row written. */
export interface SentItem {
  person_id: string;
  id: string;
}

export interface Sent {
  /** The inbox rows written; empty while notifications are off. */
  items: SentItem[];
}

function invalid(field: string, message: string): OmzError {
  return OmzError.field("invalid_notification", field, message);
}

/** POST /api/v1/notify/send, operation `notify.send`. */
export async function sendTo(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  // `data` is a `serde_json::Value`: `jsonBody` keeps `1.0` and big integers as they came.
  const input = await jsonBody(c, SendInputSchema);
  actor.require(SEND);
  const people = [...new Set(input.to)].toSorted();
  if (people.length === 0 || people.length > MAX_RECIPIENTS) {
    throw invalid("to", "Choose 1 to 100 people");
  }
  if (input.title.trim() === "") {
    throw invalid("title", "A title is required");
  }
  if (!input.url.startsWith("/")) {
    throw invalid("url", "Use an app path starting with /");
  }
  let data: Record<string, unknown>;
  if (input.data === null || input.data === undefined) {
    data = {};
  } else if (isJsonObject(input.data)) {
    // `Value::Object(map)`; a number is no map even though core holds `1.0` and big integers as JS objects.
    data = { ...input.data };
  } else {
    data = { value: input.data };
  }
  data.sender = actor.person() ?? null;
  const notification: Notification = {
    ...newNotification(Kind.Module, input.title, input.body, input.url),
    subtitle: input.subtitle ?? null,
    actor: input.actor ?? null,
    thread: input.thread ?? null,
    data: sortKeys(data),
  };
  const items: SentItem[] = [];
  for (const person of people) {
    const item = await send(state, person, { ...notification });
    if (item !== undefined) {
      items.push({ person_id: person, id: item.id });
    }
  }
  const sent: Sent = { items };
  return json(c, sent);
}
