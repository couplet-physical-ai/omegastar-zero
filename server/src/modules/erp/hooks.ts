// Webhooks from the ERP: signed with the engine's hook secret, recorded once,
// and turned into notifications for the people whose documents someone else submitted or paid.

import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";

import { OmzError, bodyBytes, fromValue, jsonParam, logger, newId, readValue, serde, value } from "../../core/index.ts";
import type { AppState, OmzEnv } from "../../core/index.ts";
import { Kind as NotifyKind, Notification, nameOf, personByEmail, send } from "../notify/index.ts";
import { signed } from "./crypto.ts";
import { asciiLower, kindAppPath, kindDoctype, kindFromDoctype, kindLabel, kindSlug } from "./docs.ts";
import type { Kind } from "./docs.ts";
import { service } from "./engine.ts";
import type { Json } from "./frappe.ts";
import { ErpError, moneyOf, text } from "./model.ts";
import { load, notInstalled, secrets } from "./store.ts";

/** The header `ERPNext` signs webhook bodies in. */
export const SIGNATURE = "x-frappe-webhook-signature";
export const HOOKS_PATH = "/api/v1/erp/hooks";

const log = logger("omz_erp::hooks");

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.post(HOOKS_PATH, (c) => receive(state, c));
  return app;
}

/** One webhook body, as `setup.py` writes them. */
export interface Hook {
  event: string;
  doctype: string;
  name: string;
  owner: string | null;
  modified_by: string | null;
  party: string | null;
  total: Json;
  currency: string | null;
  references: Reference[];
}

export interface Reference {
  doctype: string;
  name: string;
}

/** A notification for `to`, the owner of a document `actor` acted on. */
export interface Notice {
  to: string;
  title: string;
  body: string;
  url: string;
  kind: Kind;
  id: string;
}

/** `struct Reference`. */
const ReferenceSchema = serde(z.object({ doctype: z.string(), name: z.string() }), { name: "Reference" });

/** `struct Hook`: every field after `name` is `#[serde(default)]`. */
export const HookSchema = serde(
  z.object({
    event: z.string(),
    doctype: z.string(),
    name: z.string(),
    owner: serde(z.string().nullish(), { default: true }),
    modified_by: serde(z.string().nullish(), { default: true }),
    party: serde(z.string().nullish(), { default: true }),
    total: serde(value(), { default: true }),
    currency: serde(z.string().nullish(), { default: true }),
    references: serde(z.array(ReferenceSchema), { default: true }),
  }),
  { name: "Hook" },
);

/** `serde_json::from_value::<Hook>(raw)`; throws serde's error when it does not fit. */
export function hookFrom(raw: Json): Hook {
  const read = fromValue(HookSchema, raw);
  return {
    event: read.event,
    doctype: read.doctype,
    name: read.name,
    owner: read.owner ?? null,
    modified_by: read.modified_by ?? null,
    party: read.party ?? null,
    total: (read.total ?? null) as Json,
    currency: read.currency ?? null,
    references: read.references,
  };
}

function same(a: string, b: string): boolean {
  return asciiLower(a) === asciiLower(b);
}

/** What `event` tells the owner of the document, unless they did it themselves. */
export function notice(event: Hook, actorName: string): Notice | null {
  const kind = kindFromDoctype(event.doctype);
  if (kind === null) return null;
  const owner = event.owner;
  if (owner === null) return null;
  const actor = event.modified_by ?? "";
  if (same(owner, actor) || kind === "payment") return null;
  const total = moneyOf(event.total, event.currency ?? "USD");
  const party = event.party ?? "";
  let verb: string;
  switch (kind) {
    case "purchase_order":
      verb = "placed";
      break;
    case "bill":
    case "invoice":
      verb = "submitted";
      break;
    default:
      return null;
  }
  return {
    to: owner,
    title: `${actorName} ${verb} ${kindLabel(kind)} ${event.name}`,
    body: `${party}, ${total.amount} ${total.currency}`,
    url: kindAppPath(kind, event.name),
    kind,
    id: event.name,
  };
}

/** What a payment tells the owner of each document it settles; `owners` gives each document's owner. */
export function paidNotices(
  event: Hook,
  actorName: string,
  settled: ReadonlyArray<readonly [Reference, string]>,
): Notice[] {
  const actor = event.modified_by ?? "";
  const found: Notice[] = [];
  for (const [ref, owner] of settled) {
    if (same(owner, actor)) continue;
    const kind = kindFromDoctype(ref.doctype);
    if (kind === null) continue;
    const verb = kind === "invoice" ? "recorded a payment of" : "paid";
    found.push({
      to: owner,
      title: `${actorName} ${verb} ${kindLabel(kind)} ${ref.name}`,
      body: `Payment ${event.name} to ${event.party ?? ""}`,
      url: kindAppPath(kind, ref.name),
      kind,
      id: ref.name,
    });
  }
  return found;
}

function unsigned(): ErpError {
  return ErpError.fromCore(OmzError.domain(
    401,
    "erp_bad_signature",
    "the webhook signature does not match",
    "Webhooks come from the ERP; erp.admin_reconfigure sets their secret again.",
  ));
}

/** Records the event; false when it was already recorded. */
async function record(state: AppState, event: Hook, body: Json): Promise<boolean> {
  const sql = state.db().sql;
  const done = await sql.unsafe(
      "INSERT INTO omz.erp_events (id, event, doctype, docname, actor_email, data) VALUES ($1, $2, $3, $4, $5, $6) " +
        "ON CONFLICT (event, doctype, docname) DO NOTHING",
      [
        newId(),
        event.event,
        event.doctype,
        event.name,
        event.modified_by === null ? null : asciiLower(event.modified_by),
        jsonParam(sql, body),
      ],
    );
  return done.count > 0;
}

/** The owners of the documents a payment settles, read as the service account. */
async function owners(state: AppState, references: Reference[]): Promise<Array<[Reference, string]>> {
  let frappe;
  try {
    const engine = await load(state);
    frappe = await service(state, engine);
  } catch {
    return [];
  }
  const found: Array<[Reference, string]> = [];
  for (const ref of references) {
    try {
      const doc = await frappe.get(ref.doctype, ref.name);
      found.push([ref, text(doc, "owner")]);
    } catch (error) {
      log.warn("the paid document could not be read", { error: String(error), doc: ref.name });
    }
  }
  return found;
}

async function deliver(state: AppState, notices: Notice[], actor: string | null): Promise<void> {
  for (const item of notices) {
    const person = await personByEmail(state, item.to);
    if (person === undefined) continue;
    const message = Notification.new(NotifyKind.Module, item.title, item.body, item.url);
    message.actor = actor;
    message.thread = `erp:${kindSlug(item.kind)}:${item.id}`;
    message.data = { doctype: kindSlug(item.kind), id: item.id, module: "erp" };
    await send(state, person, message);
  }
}

function jsonFailure(cause: unknown): ErpError {
  return ErpError.fromCore(OmzError.json(cause));
}

async function receive(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const body = await bodyBytes(c);
  const engine = await load(state);
  if (engine.phase !== "installed") throw ErpError.fromCore(notInstalled());
  const kept = await secrets(state, engine);
  const signature = headerText(c.req.header(SIGNATURE) ?? null);
  if (!signed(kept.hook, body, signature)) throw unsigned();
  let raw: Json;
  let event: Hook;
  try {
    raw = readValue(body) as Json;
    event = hookFrom(raw);
  } catch (error) {
    throw jsonFailure(error);
  }
  if (!(await record(state, event, raw))) return c.json({ recorded: false }, 200);
  const actorEmail = event.modified_by ?? "";
  const actor = (await personByEmail(state, actorEmail)) ?? null;
  const actorName = actor === null ? actorEmail : await nameOf(state, actor);
  const notices =
    event.doctype === kindDoctype("payment")
      ? paidNotices(event, actorName, await owners(state, event.references))
      : [notice(event, actorName)].filter((found): found is Notice => found !== null);
  await deliver(state, notices, actor);
  return c.json({ recorded: true }, 200);
}

/** A header as axum's `to_str` reads it: empty when absent or not visible ASCII. */
function headerText(header: string | null): string {
  if (header === null) return "";
  return /^[\t\x20-\x7e]*$/.test(header) ? header : "";
}
