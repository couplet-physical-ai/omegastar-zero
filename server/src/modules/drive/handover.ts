/**
 * A deleted person's files. Before People deletes someone, the server acts as them once more. It gathers everything
 * in their personal drive into one folder named after them and shares it with the receiver as editor. So file ids,
 * shares and links keep working. The engine account stays (it cannot sign in again). The receiver sees the folder
 * at the top of their own drive; when they delete it, or delete the last thing in it, the leaver's drive goes for good.
 *
 * A delete that names no receiver answers as it always did, whatever Drive's state. The files go to the admin doing
 * it when Drive can. Otherwise they wait as a pending hand-over (engine account and space kept) that an admin hands
 * over later (`drive.handovers_assign`) or discards (`drive.handovers_delete`).
 */

import type { Context } from "hono";

import { type Actor, type AppState, logger, newId, nowTimestamp, OmzError, type OmzEnv, actorOf, audit, jsonBody, pathParam, queryParams } from "../../core/index.ts";
import { asLeaver, type Backend, SYSTEM } from "./backend.ts";
import { type Call, backendOf, call, callerOf, rememberIdentity } from "./context.ts";
import * as live from "./live.ts";
import { ADMIN, AssignHandover, type DriveHandover, type DriveItem, errors, HandoversQuery, READ, WRITE } from "./model.ts";
import { itemUrl, tell } from "./notices.ts";

const log = logger("omz_drive::handover");

interface Row {
  id: string;
  leaver_id: string;
  leaver_name: string;
  leaver_email: string | null;
  receiver_id: string | null;
  receiver_name: string | null;
  drive_id: string | null;
  folder_id: string | null;
  folder_name: string | null;
  reason: string | null;
  created_by: string | null;
  created_at: string;
  removed_at: string | null;
}

const COLUMNS =
  "id::text AS id, leaver_id::text AS leaver_id, leaver_name, leaver_email, receiver_id::text AS receiver_id, receiver_name, " +
  "drive_id, folder_id, folder_name, reason, created_by::text AS created_by, " +
  `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at, ` +
  `to_char(removed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS removed_at`;

export interface Leaver {
  id: string;
  name: string;
  email: string | null;
}

export interface Receiver {
  id: string;
  name: string;
}

type Trail = (outcome: string, extra?: Record<string, unknown>) => Promise<void>;

/** One audit entry per hand-over run: who ran it, the leaver, the receiver, start, end and outcome. */
function trailFor(state: AppState, actor: Actor, leaver: string, receiver: string | null): Trail {
  const started = nowTimestamp();
  return async (outcome, extra = {}) => {
    try {
      await audit.record(state.db().sql, actor, "drive.handover", `person:${leaver}`, { receiver, outcome, started_at: started, ended_at: nowTimestamp(), ...extra });
    } catch (error) {
      log.warn("the hand-over audit entry was not written", { error: String(error) });
    }
  };
}

/**
 * Hands `leaver`'s files to `receiver`, who was named for it. Answers `false` when there was nothing to do: Drive
 * is not installed, or the leaver never used Drive or has no files. With Drive installed but off or starting, someone
 * who used Drive is not handed over and the delete stops (`409 drive_off` / `drive_not_ready`); any engine failure
 * is `502 drive_handover_failed`. Nothing is deleted then.
 */
export async function handOver(state: AppState, actor: Actor, leaver: Leaver, receiver: Receiver): Promise<boolean> {
  let backend: Backend;
  try {
    backend = await backendOf(state);
  } catch (error) {
    if (!(await usedDrive(state, leaver.id))) return false;
    // Drive removed but not purged: its files stay on the volume, so the leaver's wait for an admin.
    if (error instanceof OmzError && error.code === "drive_not_installed") {
      await keep(state, actor, leaver, reasonOf(error));
      return false;
    }
    throw error;
  }
  if (!(await known(state, backend, leaver.id))) return false;
  return await give(state, actor, backend, leaver, receiver, null);
}

/**
 * For a delete that names no receiver: never fails it. Hands the files to `heir` (the admin doing the delete)
 * when Drive can; otherwise, for someone Drive knows, keeps them as a pending hand-over.
 */
export async function handOverOrKeep(state: AppState, actor: Actor, leaver: Leaver, heir: Receiver | null): Promise<void> {
  let reason: string;
  // Set once the engine answered and knows the leaver: from then on their files are kept whatever fails.
  let theirs = false;
  try {
    const backend = await backendOf(state);
    if (!(await known(state, backend, leaver.id))) return;
    theirs = true;
    if (heir === null) reason = "Nobody was named to receive the files.";
    else {
      await give(state, actor, backend, leaver, heir, null);
      return;
    }
  } catch (error) {
    if (!theirs && !(await usedDrive(state, leaver.id).catch(() => true))) return;
    reason = reasonOf(error);
  }
  await keep(state, actor, leaver, reason).catch((error: unknown) => log.warn("the pending hand-over was not recorded", { leaver: leaver.id, error: String(error) }));
}

function reasonOf(error: unknown): string {
  const code = error instanceof OmzError ? error.code : null;
  if (code === "drive_off") return "Drive was turned off.";
  if (code === "drive_not_ready") return "Drive was starting.";
  if (code === "drive_not_installed") return "Drive was not installed.";
  return "The file engine failed.";
}

/** Records a pending hand-over for `leaver`: their engine account and space stay until an admin decides. */
async function keep(state: AppState, actor: Actor, leaver: Leaver, reason: string): Promise<void> {
  const seen = await state
    .db()
    .sql.unsafe<{ personal_drive_id: string | null }[]>("SELECT personal_drive_id FROM omz.drive_people WHERE person_id = $1", [leaver.id]);
  await state
    .db()
    .sql.unsafe(
      "INSERT INTO omz.drive_handovers (id, leaver_id, leaver_name, leaver_email, drive_id, reason, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7) " +
        "ON CONFLICT DO NOTHING",
      [newId(), leaver.id, leaver.name, leaver.email, seen[0]?.personal_drive_id ?? null, reason, actor.person() ?? null],
    );
  await trailFor(state, actor, leaver.id, null)("kept for later", { reason });
  log.info("a deleted person's files wait for an admin", { leaver: leaver.id, reason });
}

/**
 * Moves the leaver's files into one folder named after them and shares it with `receiver`; `pending` is the pending
 * hand-over this completes. Answers `false` when the leaver has no files. Engine failures are `502`.
 */
async function give(state: AppState, actor: Actor, backend: Backend, leaver: Leaver, receiver: Receiver, pending: string | null): Promise<boolean> {
  const trail = trailFor(state, actor, leaver.id, receiver.id);
  if (pending === null) {
    // A retried delete: the files were handed over the first time, so that hand-over stands.
    const before = await state
      .db()
      .sql.unsafe("SELECT 1 FROM omz.drive_handovers WHERE leaver_id = $1 AND removed_at IS NULL AND receiver_id IS NOT NULL", [leaver.id]);
    if (before.length > 0) return true;
  }
  try {
    // From here Drive acts as the leaver in the engine; every outcome is in the audit log.
    const identity = await rememberIdentity(state, backend, leaver.id, asLeaver(leaver.id));
    if (identity.personal_drive_id === null) {
      await trail("nothing to hand over");
      return false;
    }
    const drive = await backend.drive(asLeaver(leaver.id), identity.personal_drive_id);
    const root = await backend.list(asLeaver(leaver.id), drive.root_id);
    if (root.children.length === 0) {
      await trail("nothing to hand over");
      return false;
    }
    const receiverIdentity = await rememberIdentity(state, backend, receiver.id);
    const made = await backend.handOver(
      asLeaver(leaver.id),
      { kind: "person", engine_id: receiverIdentity.engine_user_id, name: receiver.name, username: receiver.id, email: null },
      leaver.name,
    );
    await backend.updateDrive(SYSTEM, made.drive_id, { quota: null }).catch((error: unknown) => {
      log.warn("the leaver's drive keeps its quota", { error: String(error) });
    });
    const sql = state.db().sql;
    if (pending === null) {
      await sql.unsafe(
        "INSERT INTO omz.drive_handovers (id, leaver_id, leaver_name, leaver_email, receiver_id, receiver_name, drive_id, folder_id, folder_name, created_by) " +
          "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
        [newId(), leaver.id, leaver.name, leaver.email, receiver.id, receiver.name, made.drive_id, made.folder_id, made.folder_name, actor.person() ?? null],
      );
    } else {
      await sql.unsafe(
        "UPDATE omz.drive_handovers SET receiver_id = $2, receiver_name = $3, drive_id = $4, folder_id = $5, folder_name = $6, reason = NULL WHERE id::text = $1",
        [pending, receiver.id, receiver.name, made.drive_id, made.folder_id, made.folder_name],
      );
    }
    await trail("done", { folder: made.folder_name });
    await tell(state, [receiver.id], {
      kind: "drive.handover",
      title: `You received ${leaver.name}'s files`,
      body: `They are in the folder ${made.folder_name} in your drive.`,
      url: itemUrl(made.folder_id),
      item_id: made.folder_id,
      actor: actor.person() ?? null,
    });
    live.publish({ kind: "items", drive_id: null, item_id: made.folder_id }, [receiver.id]);
    return true;
  } catch (error) {
    log.warn("the hand-over failed", { leaver: leaver.id, error: String(error) });
    await trail("failed");
    throw errors.handoverFailed();
  }
}

/** Whether Drive has seen `person` (they used Drive, so they may have files). */
async function usedDrive(state: AppState, person: string): Promise<boolean> {
  const rows = await state.db().sql.unsafe("SELECT 1 FROM omz.drive_people WHERE person_id = $1", [person]);
  return rows.length > 0;
}

/** Whether the engine has an account for `person`: Drive has seen them, or a sync app made their account. */
async function known(state: AppState, backend: Backend, person: string): Promise<boolean> {
  if (await usedDrive(state, person)) return true;
  try {
    return (await backend.user(SYSTEM, person)) !== null;
  } catch {
    return true;
  }
}

/** Hand-overs not removed: those `receiver` received, or every one (`null`); `status` narrows to pending or open. */
async function openRows(state: AppState, receiver: string | null, status: "pending" | "open" | null = null): Promise<Row[]> {
  return await state
    .db()
    .sql.unsafe<Row[]>(
      `SELECT ${COLUMNS} FROM omz.drive_handovers WHERE removed_at IS NULL AND ($1::uuid IS NULL OR receiver_id = $1) ` +
        "AND ($2::text IS NULL OR ($2 = 'pending') = (receiver_id IS NULL)) ORDER BY id DESC",
      [receiver, status],
    );
}

/** The receiver's open hand-over folders, as items with `handover` set, for the top of their personal root. */
export async function handoverRefs(x: Call): Promise<DriveItem[]> {
  const rows = (await openRows(x.state, x.person, "open")).filter((row) => row.folder_id !== null);
  // Every folder is read at once; the answer keeps the rows' order.
  const items = await Promise.all(
    rows.map(async (row): Promise<DriveItem | null> => {
      try {
        const item = await x.backend.item(x.who, row.folder_id as string);
        return { ...item, handover: { id: row.id, from_name: row.leaver_name } };
      } catch {
        // Gone in the engine; the hand-over is closed on its next delete.
        return null;
      }
    }),
  );
  return items.filter((item): item is DriveItem => item !== null);
}

/** The hand-over `folderId` is the folder of, as its receiver (or an admin) sees it; `null` for any other folder. */
export async function handoverOf(x: Call, folderId: string): Promise<{ id: string; from_name: string } | null> {
  const rows = await x.state
    .db()
    .sql.unsafe<Row[]>(`SELECT ${COLUMNS} FROM omz.drive_handovers WHERE folder_id = $1 AND removed_at IS NULL`, [folderId]);
  const row = rows[0];
  if (row === undefined || (row.receiver_id !== x.person && !x.actor.can(ADMIN))) return null;
  return { id: row.id, from_name: row.leaver_name };
}

export async function isHandoverFolder(x: Call, itemId: string): Promise<boolean> {
  const rows = await x.state
    .db()
    .sql.unsafe("SELECT 1 FROM omz.drive_handovers WHERE folder_id = $1 AND removed_at IS NULL", [itemId]);
  return rows.length > 0;
}

/**
 * Deletes the folder and the leaver's drive for good, and closes the hand-over; for a pending one (discarded),
 * the leaver's drive.
 */
async function close(x: Pick<Call, "state" | "actor" | "backend">, row: Row): Promise<void> {
  const person = x.actor.person() ?? null;
  if (row.receiver_id === null || row.receiver_id !== person) x.actor.require(ADMIN);
  let driveId = row.drive_id;
  if (driveId === null) {
    try {
      driveId = (await rememberIdentity(x.state, x.backend, row.leaver_id, asLeaver(row.leaver_id))).personal_drive_id;
    } catch (error) {
      log.warn("the leaver's drive was not found", { leaver: row.leaver_id, error: String(error) });
    }
  }
  if (driveId !== null) await x.backend.purgePersonalDrive(SYSTEM, driveId);
  await x.state
    .db()
    .sql.unsafe("UPDATE omz.drive_handovers SET removed_at = now(), removed_by = $2 WHERE id::text = $1", [row.id, person]);
  if (driveId !== null) await x.state.db().sql.unsafe("DELETE FROM omz.drive_comments WHERE item_id LIKE $1", [`${driveId}!%`]);
  await audit.record(x.state.db().sql, x.actor, "drive.handovers_delete", `person:${row.leaver_id}`, { handover: row.id, pending: row.receiver_id === null });
  if (row.receiver_id !== null) live.publish({ kind: "items", drive_id: null, item_id: row.folder_id }, [row.receiver_id]);
}

/** After an item was deleted or moved out of `parentId`: an emptied hand-over folder closes its hand-over. */
export async function afterDelete(x: Call, parentId: string): Promise<void> {
  const rows = await x.state
    .db()
    .sql.unsafe<Row[]>(`SELECT ${COLUMNS} FROM omz.drive_handovers WHERE folder_id = $1 AND removed_at IS NULL`, [parentId]);
  const row = rows[0];
  if (row === undefined) return;
  const listing = await x.backend.list(x.who, parentId);
  if (listing.children.length > 0) return;
  if (row.receiver_id !== x.person && !x.actor.can(ADMIN)) return;
  await close(x, row);
}

function view(row: Row): DriveHandover {
  const status = row.removed_at !== null ? "removed" : row.receiver_id === null ? "pending" : "open";
  return { ...row, status };
}

/** `drive.handovers_list`. */
export async function handoversList(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  actor.require(READ);
  const { person } = callerOf(actor);
  const { all, status } = queryParams(c, HandoversQuery);
  // Hand-overs that happened, unless status=pending asks for the ones waiting for a receiver (drive:admin).
  if (all === true || status === "pending") actor.require(ADMIN);
  const rows = await openRows(state, all === true || status === "pending" ? null : person, status ?? "open");
  const { pageOf } = await import("./api.ts");
  return c.json(pageOf(rows.map(view), c));
}

/** `drive.handovers_delete`, and `drive.items_delete` on a hand-over folder (`folderId`). */
export async function handoversDelete(c: Context<OmzEnv>, state: AppState, folderId?: string): Promise<Response> {
  const x = await call(c, state, WRITE);
  const rows =
    folderId === undefined
      ? await state
          .db()
          .sql.unsafe<Row[]>(`SELECT ${COLUMNS} FROM omz.drive_handovers WHERE id::text = $1 AND removed_at IS NULL`, [
            pathParam(c, "handover").toLowerCase(),
          ])
      : await state
          .db()
          .sql.unsafe<Row[]>(`SELECT ${COLUMNS} FROM omz.drive_handovers WHERE folder_id = $1 AND removed_at IS NULL`, [folderId]);
  const row = rows[0];
  if (row === undefined || (row.receiver_id !== x.person && !x.actor.can(ADMIN))) throw errors.notFound("hand-over");
  await close(x, row);
  return c.body(null, 204);
}

/** `drive.handovers_assign`: hands a pending hand-over to a person now (drive:admin). */
export async function handoversAssign(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  actor.require(ADMIN);
  const body = await jsonBody(c, AssignHandover);
  const rows = await state
    .db()
    .sql.unsafe<Row[]>(`SELECT ${COLUMNS} FROM omz.drive_handovers WHERE id::text = $1 AND removed_at IS NULL`, [pathParam(c, "handover").toLowerCase()]);
  const row = rows[0];
  if (row === undefined) throw errors.notFound("hand-over");
  if (row.receiver_id !== null) throw OmzError.conflict("drive_handover_open", "This hand-over already has a receiver.");
  const receiver = await activePerson(state, body.receiver);
  if (receiver === null || receiver.id === row.leaver_id) {
    throw OmzError.field("drive_receiver_invalid", "receiver", "Pick an active person other than the one who was deleted.");
  }
  const backend = await backendOf(state, c.req.raw.signal);
  const leaver = { id: row.leaver_id, name: row.leaver_name, email: row.leaver_email };
  const given = await give(state, actor, backend, leaver, receiver, row.id);
  if (!given) {
    // Nothing in their drive: the hand-over closes, and the empty drive goes.
    await close({ state, actor, backend }, row);
  }
  const after = await state.db().sql.unsafe<Row[]>(`SELECT ${COLUMNS} FROM omz.drive_handovers WHERE id::text = $1`, [row.id]);
  return c.json(view(after[0] ?? row));
}

/** An active person by id or email, as a receiver. */
async function activePerson(state: AppState, wanted: string): Promise<Receiver | null> {
  const rows = await state
    .db()
    .sql.unsafe<{ id: string; name: string }[]>(
      "SELECT p.id::text AS id, p.name FROM omz.people p WHERE p.active AND (p.id::text = lower($1) OR lower(p.email) = lower($1) " +
        "OR EXISTS (SELECT 1 FROM omz.people_emails e WHERE e.person_id = p.id AND lower(e.email) = lower($1)))",
      [wanted],
    );
  return rows[0] ?? null;
}
