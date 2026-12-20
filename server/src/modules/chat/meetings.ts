// What Meetings needs from chat: the realm's video call button and posting a meeting link as a person.

import { type AppState, OmzError } from "../../core/index.ts";
import { authenticatedRequest, toJson } from "./api.ts";
import * as storage from "./storage.ts";
import { ownerAccount } from "./storage.ts";
import { isSuccess, sendForm } from "./zulip.ts";

/** Zulip's `video_chat_provider` for no video calls. */
const PROVIDER_NONE = 0;
/** Zulip's `video_chat_provider` for Jitsi Meet. */
const PROVIDER_JITSI = 1;

/** The realm fields that point Zulip's video call button at `url`, or turn the button off. */
export function videoCallFields(url: string | null): Map<string, string> {
  const fields = new Map<string, string>();
  if (url !== null) {
    fields.set("jitsi_server_url", JSON.stringify(url));
    fields.set("video_chat_provider", String(PROVIDER_JITSI));
  } else {
    fields.set("video_chat_provider", String(PROVIDER_NONE));
  }
  return fields;
}

/**
 * Points Zulip's video call button at `url`, such as `https://work.example.com/meet`, which then
 * opens `<url>/<room>`; `null` turns the button off. Runs as the chat service owner.
 */
export async function setVideoCalls(state: AppState, url: string | null, signal?: AbortSignal): Promise<void> {
  const owner = await ownerAccount(state);
  // `signal`: the calling handler's request, aborted when its client goes away (a dropped future in Rust).
  const request = (await authenticatedRequest(state, owner, "PATCH", "/api/v1/realm", null)).abortOn(signal);
  const [status, body] = await sendForm(request, videoCallFields(url));
  if (!isSuccess(status)) {
    throw OmzError.conflict("chat_refused", `Zulip refused the video call setting: ${toJson(body)}`);
  }
}

/** Posts `content` to `channel` under `topic` as `person`, through their own chat account. */
export async function post(
  state: AppState,
  person: string,
  channel: string,
  topic: string,
  content: string,
  signal?: AbortSignal,
): Promise<void> {
  const account = await storage.account(state, person);
  const fields = new Map<string, string>([
    ["type", "stream"],
    ["to", channel],
    ["topic", topic],
    ["content", content],
  ]);
  const request = (await authenticatedRequest(state, account, "POST", "/api/v1/messages", null)).abortOn(signal);
  const [status, body] = await sendForm(request, fields);
  if (!isSuccess(status)) {
    throw OmzError.badRequest("chat_post_failed", `cannot post to ${channel}: ${toJson(body)}`);
  }
}
