//! The server checks signing-engine webhooks against its hook secret and prior events.
//! It sends the sender notifications for viewed, signed, completed and declined events.
//! Open screens receive live updates. OMZ keeps the signed PDF and certificate for completed documents.

import { createHash, timingSafeEqual } from "node:crypto";

import { Hono } from "hono";

import { bodyBytes, logger, OmzError, readValue, sortKeys } from "../../core/index.ts";
import type { AppState, OmzEnv } from "../../core/index.ts";
import { Notification, send } from "../notify/index.ts";
import { secret } from "../services/index.ts";
import { Caller } from "./api.ts";
import { fetch as fetchDocument } from "./documents.ts";
import { HOOK_SECRET, load, stateBase } from "./engine.ts";
import { keep } from "./files.ts";
import { ID } from "./perms.ts";
import { publish } from "./live.ts";
import { idText } from "./model.ts";
import { ensure, ownerOfTeam } from "./people.ts";
import { forgetWaiting } from "./waiting.ts";
import { asI64 as valueAsI64, asStr as valueAsStr, get, type Int } from "./value.ts";

export const PATH = "/api/v1/sign/hooks";
const log = logger("omz_sign::hooks");
const SECRET_HEADER = "x-documenso-secret";

/** `POST /api/v1/sign/hooks`. Not an operation, so it has no OpenAPI entry. */
export function routes(app: AppState): Hono<OmzEnv> {
  return new Hono<OmzEnv>().post(PATH, async (c) => {
    const body = await bodyBytes(c);
    const [status, json] = await receive(app, c.req.raw.headers, body, c.req.raw.signal);
    return c.json(json, status);
  });
}

/** What one recipient did, as the webhook tells it. */
export interface Step {
  recipient: Int;
  name: string;
  opened: boolean;
  signed: boolean;
  declined: boolean;
  reason: string | null;
  /** Signers and approvers sign; viewers only open and are done. */
  role: string;
}

type Json = unknown;

function asStr(value: Json): string | null {
  return valueAsStr(value) ?? null;
}

/** serde_json's `as_i64`: integers only (a float such as `7.0` is not one). */
function asI64(value: Json): Int | null {
  return valueAsI64(value) ?? null;
}

/**
 * Each recipient's step in the webhook's document. Copies are left out:
 * the engine marks a copy signed from the start, and it does nothing itself.
 */
export function steps(document: Json): Step[] {
  const all = get(document, "recipients");
  if (!Array.isArray(all)) {
    return [];
  }
  return all
    .filter((r) => asStr(get(r, "role")) !== "CC")
    .map((r) => {
      const text = (key: string): string => asStr(get(r, key)) ?? "";
      const named = text("name");
      const reason = text("rejectionReason");
      return {
        recipient: asI64(get(r, "id")) ?? 0,
        name: named !== "" ? named : text("email"),
        opened: text("readStatus") === "OPENED",
        signed: text("signingStatus") === "SIGNED",
        declined: text("signingStatus") === "REJECTED",
        reason: reason !== "" ? reason : null,
        role: text("role"),
      };
    });
}

/** What the sender hears about one recipient, given what the server heard before. */
export type News = "Viewed" | "Signed" | "Declined";

export function news(before: [boolean, boolean, boolean], step: Step): News[] {
  const [opened, signed, declined] = before;
  const out: News[] = [];
  if (step.opened && !opened && !step.signed && !step.declined) {
    out.push("Viewed");
  }
  if (step.signed && !signed) {
    out.push("Signed");
  }
  if (step.declined && !declined) {
    out.push("Declined");
  }
  return out;
}

/** The notification for `news` of `step` on document `title`. */
export function notification(item: News, step: Step, title: string, document: Int): Notification {
  const verb =
    item === "Viewed"
      ? "opened"
      : item === "Declined"
        ? "declined"
        : step.role === "APPROVER"
          ? "approved"
          : step.role === "VIEWER"
            ? "viewed"
            : "signed";
  const body =
    item === "Declined" && step.reason !== null
      ? `${step.name} ${verb} ${title}: ${step.reason}`
      : `${step.name} ${verb} ${title}`;
  const note = Notification.new("module", `${step.name} ${verb}`, body, `/sign/documents/${document}`);
  note.subtitle = title;
  note.thread = `sign.${document}`;
  note.data = sortKeys({ module: ID, document_id: String(document), recipient_id: String(step.recipient) });
  return note;
}

function completed(title: string, document: Int): Notification {
  const note = Notification.new(
    "module",
    "Signed by everyone",
    `${title} is complete; the signed PDF is in Sign`,
    `/sign/documents/${document}`,
  );
  note.subtitle = title;
  note.thread = `sign.${document}`;
  note.data = sortKeys({ module: ID, document_id: String(document) });
  return note;
}

function sha256(text: string): Buffer {
  return createHash("sha256").update(text, "utf8").digest();
}

/** Checks the engine's secret header. */
export function authentic(headers: Headers, secretValue: string): boolean {
  const given = headers.get(SECRET_HEADER);
  if (given === null || !visibleAscii(given)) {
    return false;
  }
  // Comparing digests keeps the time taken independent of how much of the secret matches.
  return secretValue !== "" && timingSafeEqual(sha256(given), sha256(secretValue));
}

/** `HeaderValue::to_str` succeeds only for visible ASCII, space and tab. */
function visibleAscii(value: string): boolean {
  return /^[\t\x20-\x7e]*$/.test(value);
}

/** The engine's webhook: always `200 {"ok": true}` once authentic, handling failures only logged. */
/** `signal` aborts the engine calls the handler makes when the engine stops waiting for its answer. */
async function receive(
  app: AppState,
  headers: Headers,
  body: Uint8Array,
  signal: AbortSignal | null = null,
): Promise<[200, { ok: true }]> {
  const secretValue = (await secret(app, ID, HOOK_SECRET)) ?? "";
  if (!authentic(headers, secretValue)) {
    throw OmzError.unauthorized();
  }
  let hook: Json;
  try {
    // `serde_json::from_slice::<Value>` on the bytes: serde's texts, numbers and key order.
    hook = readValue(body) as Json;
  } catch (error) {
    // `serde_json::Error` becomes `Error::Json`: 500 internal_error.
    throw OmzError.json(error);
  }
  const event = asStr(get(hook, "event")) ?? "";
  const payload = get(hook, "payload");
  const document = payload === undefined ? null : payload;
  // Every event may change who still has to sign, so the kept lists go before and after it is handled.
  forgetWaiting();
  try {
    await handle(app, event, document, signal);
  } catch (error) {
    log.warn("cannot handle a signing webhook", { error: errorText(error), event });
  } finally {
    forgetWaiting();
  }
  return [200, { ok: true }];
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function handle(app: AppState, event: string, document: Json, signal: AbortSignal | null): Promise<void> {
  const id = asI64(get(document, "id")) ?? 0;
  const team = asI64(get(document, "teamId")) ?? 0;
  const owner = await ownerOfTeam(app, team);
  if (owner === null) {
    return;
  }
  const title = asStr(get(document, "title")) ?? "";
  const sql = app.db().sql;
  for (const step of steps(document)) {
    const rows = await sql.unsafe(
      "INSERT INTO omz.sign_seen (document_id, recipient_id) VALUES ($1, $2) " +
        "ON CONFLICT (document_id, recipient_id) DO UPDATE SET document_id = EXCLUDED.document_id " +
        "RETURNING opened, signed, declined",
      // An `Int` beyond 2^53 is a `bigint`, which core binds as `int8` with every digit.
      [id, step.recipient] as never,
    );
    const row = rows[0] as { opened: boolean; signed: boolean; declined: boolean } | undefined;
    if (row === undefined) {
      throw new Error("no rows returned by a query that expected to return at least one row");
    }
    const fresh = news([row.opened, row.signed, row.declined], step);
    if (fresh.length === 0) {
      continue;
    }
    await sql.unsafe(
      "UPDATE omz.sign_seen SET opened = opened OR $3, signed = signed OR $4, declined = declined OR $5 " +
        "WHERE document_id = $1 AND recipient_id = $2",
      [id, step.recipient, step.opened, step.signed, step.declined] as never,
    );
    for (const item of fresh) {
      await send(app, owner, notification(item, step, title, id));
      const kind =
        item === "Viewed" ? "document.viewed" : item === "Signed" ? "document.signed" : "document.declined";
      publish({
        kind,
        document_id: String(id),
        recipient_id: String(step.recipient),
        actor_name: step.name,
        owner,
      });
    }
  }
  const status = asStr(get(document, "status")) ?? "";
  if (event === "DOCUMENT_COMPLETED" || status === "COMPLETED") {
    await finish(app, owner, id, title, document, signal);
  }
}

/** Once per document: tells the sender, keeps the signed PDF and certificate, updates their screens. */
async function finish(
  app: AppState,
  owner: string,
  id: Int,
  title: string,
  document: Json,
  signal: AbortSignal | null,
): Promise<void> {
  const result = await app.db().sql.unsafe("INSERT INTO omz.sign_events (id) VALUES ($1) ON CONFLICT DO NOTHING", [`completed.${id}`]);
  if (result.count !== 1) {
    return;
  }
  await send(app, owner, completed(title, id));
  publish({
    kind: "document.completed",
    document_id: String(id),
    recipient_id: null,
    actor_name: null,
    owner,
  });
  const state = await load(app);
  const base = stateBase(state);
  if (base === null) {
    return;
  }
  const account = await ensure(app, owner, signal);
  const caller = new Caller({
    person: owner,
    engine: account.client(app, base, signal),
    account,
    publicUrl: state.public_url,
  });
  let full: Json;
  try {
    full = await fetchDocument(caller, id);
  } catch {
    full = document;
  }
  if (idText(full, "id") === "") {
    return;
  }
  try {
    await keep(app, caller, full);
  } catch (error) {
    log.warn("cannot keep the signed PDF yet; it is kept on first download", {
      error: errorText(error),
      document: id,
    });
  }
}
