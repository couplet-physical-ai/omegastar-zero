// What the notifications module needs from chat: Zulip hands its push decisions to the daemon's
// push bouncer, for the people who have a push token registered in Zulip.

import type { AppState } from "../../core/index.ts";
import { authenticatedRequest } from "./api.ts";
import { account, dbQuery, pool } from "./storage.ts";
import { sendForm } from "./zulip.ts";

/**
 * Registers `token` with Zulip as an Apple push token of `person`'s chat account.
 * Zulip then offers that person's push notifications to its push bouncer.
 */
export async function registerPushToken(
  state: AppState,
  person: string,
  token: string,
  appId: string,
): Promise<void> {
  const found = await account(state, person);
  const fields = new Map<string, string>([
    ["token", token],
    ["appid", appId],
  ]);
  const request = await authenticatedRequest(state, found, "POST", "/api/v1/users/me/apns_device_token", null);
  await sendForm(request, fields);
}

/** The person whose chat account has Zulip user id `zulipUserId` (Rust `i64`, exact: bound as its digits). */
export async function personForChatUser(state: AppState, zulipUserId: bigint): Promise<string | null> {
  const sql = pool(state);
  const rows = await dbQuery(
    () => sql<{ person_id: string }[]>`SELECT person_id FROM omz.chat_accounts WHERE zulip_user_id = ${zulipUserId}`,
  );
  return rows[0]?.person_id ?? null;
}
