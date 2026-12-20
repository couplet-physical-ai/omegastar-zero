/**
 * Drive's notices through notify: shared with you, a comment mentions you, you received a deleted person's files,
 * your drive is nearly full, your unsaved edits were kept as a copy. Each opens the item in the app. A failed notice never fails the change that made it.
 */

import { type AppState, logger } from "../../core/index.ts";
import { Kind, Notification, send } from "../notify/index.ts";
import type { Backend, Who } from "./backend.ts";
import { ID } from "./model.ts";

const log = logger("omz_drive::notices");

export type NoticeKind = "drive.share" | "drive.mention" | "drive.handover" | "drive.quota" | "drive.kept";

export interface Notice {
  kind: NoticeKind;
  title: string;
  body: string;
  /** The app path it opens. */
  url: string;
  item_id: string | null;
  actor: string | null;
}

/** The notification a notice becomes. */
export function notification(notice: Notice): Notification {
  const made = Notification.new(Kind.Module, notice.title, notice.body, notice.url);
  made.actor = notice.actor;
  made.thread = notice.item_id === null ? null : `drive:${notice.item_id}`;
  made.data = { event: notice.kind, item_id: notice.item_id, module: ID };
  return made;
}

/** Tells each of `people` once; the actor is never told about their own change. */
export async function tell(state: AppState, people: readonly string[], notice: Notice): Promise<void> {
  const seen = new Set<string>();
  for (const person of people) {
    if (seen.has(person) || person === notice.actor) continue;
    seen.add(person);
    try {
      await send(state, person, notification(notice));
    } catch (error) {
      log.warn("a Drive notice was not sent", { kind: notice.kind, error: String(error) });
    }
  }
}

/** The app path of an item. */
export function itemUrl(itemId: string): string {
  return `/drive/items/${encodeURIComponent(itemId)}`;
}

/** The app path of a drive. */
export function driveUrl(driveId: string): string {
  return `/drive/drives/${encodeURIComponent(driveId)}`;
}

/** How full a personal drive is when its owner hears about it. */
export const QUOTA_SHARE = 0.9;
/** The longest the quota check may add to an upload's answer; past it the check is dropped (the next change runs it). */
export const QUOTA_CHECK_MS = 2_000;

/**
 * After a change that adds bytes to `driveId`: tells the owner of a personal drive once when it passes 90 %
 * of its quota (remembered in `omz.drive_seen`). It forgets that once the drive is under again, so the next crossing
 * tells them again. Never fails the change. The handlers wait for it, so the notice is out when the change answers.
 */
export async function quotaWatch(state: AppState, backend: Backend, who: Who, driveId: string): Promise<void> {
  if (who.kind !== "person") return;
  try {
    const drive = await backend.drive(who, driveId, AbortSignal.timeout(QUOTA_CHECK_MS));
    if (drive.kind !== "personal" || drive.owner_id === null) return;
    const { total, used } = drive.quota;
    const sql = state.db().sql;
    const key = `quota:${driveId}`;
    const full = total !== null && total > 0 && used / total >= QUOTA_SHARE;
    if (!full) {
      await sql.unsafe("DELETE FROM omz.drive_seen WHERE person_id = $1 AND key = $2", [drive.owner_id, key]);
      return;
    }
    const fresh = await sql.unsafe<{ key: string }[]>(
      "INSERT INTO omz.drive_seen (person_id, key) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING key",
      [drive.owner_id, key],
    );
    if (fresh.length === 0) return;
    await tell(state, [drive.owner_id], {
      kind: "drive.quota",
      title: "Your drive is nearly full",
      body: `${Math.round((used / total) * 100)} % of its space is used. Delete files or empty the trash to make room.`,
      url: "/drive",
      item_id: null,
      actor: null,
    });
  } catch (error) {
    log.warn("the quota check did not run", { drive: driveId, error: String(error) });
  }
}
