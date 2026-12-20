/**
 * Restoring a version's content through the write path of `PUT content`. The head is snapshotted first (kind
 * `restore`, `restored_from` n). Then version n is written while the room still holds that head.
 */

import type { Context } from "hono";

import { type AppState, type Executor, json, logger, OmzError, type OmzEnv } from "../../../core/index.ts";

import { WireDoc } from "../blocking.ts";
import { Caller } from "../caller.ts";
import * as content from "../content.ts";
import { REPLACED } from "../content.ts";
import { convert } from "../convert.ts";
import { valueInPieces } from "../db/value.ts";
import { publishPage } from "../events.ts";
import { admit } from "../landed.ts";
import { room as liveRoom } from "../live.ts";
import { settle } from "../revs.ts";
import { pathPageVersion } from "../versions.ts";
import { type Snap, locked, takeIn } from "./snapshot.ts";

const log = logger("omz_docs::versions::restore");

/** The audit action of a restore, written with the write's own row once it is stored. */
export const RESTORED = "docs.page_version_restored";

/**
 * What a restore did. A restore that changes nothing (the head already holds version n) is a 200 no-op
 * with no snapshot, no write and no audit row.
 */
export interface Restored {
  /**
   * The page's `content_rev` after the restore.
   * Null while the write is not stored yet (202), or when its derive missed its wait (it still lands)
   */
  content_rev: number | null;
  /** The `restore` snapshot of the head taken before restoring; n for a no-op */
  version: number;
  /** false: applied and live but not stored yet (202); it is stored shortly, do not resend */
  stored: boolean;
}

/** `POST /api/v1/docs/pages/{id}/versions/{n}/restore` (docs.revision_restore). */
export async function versionRestore(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const [id, n] = pathPageVersion(c);
  // axum dropped the restore when the client went away: it stops at its next step instead.
  const restored = await restore(state, caller, id, n, c.req.raw.signal);
  const status = new content.Wrote(restored.content_rev, restored.stored).status();
  return json(c, restored, status);
}

/**
 * Restores version `n` of `page` as `caller` (edit). The snapshot is withdrawn when the write is refused.
 * `signal` (the request's) stops the restore at its next step, as a dropped Rust future stops at its next await.
 */
export async function restore(
  state: AppState,
  caller: Caller,
  page: string,
  n: number,
  signal?: AbortSignal,
): Promise<Restored> {
  await content.editor(state, caller, page, signal);
  signal?.throwIfAborted();
  admit(page);
  const target = await versionContent(state, page, n);
  signal?.throwIfAborted();
  const room = liveRoom(state, page);
  const at = await settle(state, room, signal);
  signal?.throwIfAborted();
  // `stored_doc` and `changes` in the blocking pool (here when small). The version's JSON text goes as the database
  // sent it and the current document as wire text. The target comes back as wire text for the write.
  const current = at.wire();
  // The version's text is a shared buffer (`db/value.ts`): it crosses to the pool without a copy.
  const out = await convert("restoreTarget", target.byteLength + current.length, { target, current });
  const doc = WireDoc.fromWire(out.doc);
  const changed = out.changed;
  signal?.throwIfAborted();
  if (changed === 0) {
    return { content_rev: at.rev, version: n, stored: true };
  }
  const [version, space] = await snapshot(state, caller, page, n);
  signal?.throwIfAborted();
  const audits: [string, unknown][] = [
    [REPLACED, { blocks: changed, overwrite: false }],
    [RESTORED, { from: n, version }],
  ];
  let wrote: { content_rev: number | null; stored: boolean };
  try {
    wrote = await content.replace(state, caller, room, [doc, at.sv], audits);
  } catch (error) {
    await withdraw(state, page, version);
    throw error;
  }
  publishPage(state, page, space, "version");
  return { content_rev: wrote.content_rev, version, stored: wrote.stored };
}

// The version's stored `content_json` as its JSON text (UTF-8), for the pool task.
// It is read in pieces (`db/value.ts`): one large row would be joined on the event loop.
async function versionContent(state: AppState, page: string, n: number): Promise<Uint8Array> {
  const text = await state
    .db()
    .sql.begin((tx) =>
      valueInPieces(
        tx as unknown as Executor,
        "SELECT 1 AS n, convert_to(content_json::text, 'UTF8') AS bytes FROM omz.docs_page_versions " +
          "WHERE page_id = $1 AND number = $2",
        [page, n],
      ),
    );
  if (text === undefined) {
    throw OmzError.notFound("version");
  }
  return text;
}

async function snapshot(state: AppState, caller: Caller, page: string, n: number): Promise<[number, string]> {
  return locked(state, caller, page, async (tx, space) => {
    const snap: Snap = { kind: "restore", label: null, restored_from: n };
    const version = await takeIn(tx, caller, page, snap);
    return [version.number, space] as [number, string];
  });
}

// A refused restore leaves no snapshot behind; its number is never handed out again (the counter keeps it).
async function withdraw(state: AppState, page: string, number: number): Promise<void> {
  try {
    await state
      .db()
      .sql.unsafe(
        "DELETE FROM omz.docs_page_versions WHERE page_id = $1 AND number = $2 AND kind = 'restore'",
        [page, number],
      );
  } catch (error) {
    const e = OmzError.from(error);
    log.warn("a refused restore's snapshot stays", { page, number, error: String(e.message) });
  }
}
