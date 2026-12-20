// Links from ERP documents to tasks, chat topics and doc pages in Omegastar Zero.

import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { Temporal } from "temporal-polyfill";

import {
  OmzError,
  actorOf,
  audit,
  jsonBody,
  newId,
  parseUuid,
  pathTuple,
  serde,
  timestampFromNanos,
} from "../../core/index.ts";
import type { Actor, AppState, OmzEnv, Tx } from "../../core/index.ts";
import { kind as pathKind, names, require as requirePermission } from "./api.ts";
import { asciiLower, kindDoctype, kindLabel, kindSlug } from "./docs.ts";
import type { Kind, Person } from "./docs.ts";
import { withSession } from "./keys.ts";
import { ErpError, formSegment } from "./model.ts";
import type { Items } from "./model.ts";
import { READ, WRITE } from "./index.ts";

type HonoContext = Context<OmzEnv>;

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/erp/:doctype/:id/links", (c) => linksList(state, c));
  app.post("/api/v1/erp/:doctype/:id/links", (c) => linksCreate(state, c));
  app.delete("/api/v1/erp/:doctype/:id/links/:link", (c) => linksDelete(state, c));
  return app;
}

/** A link from a document to a task, chat topic or doc page. */
export interface Link {
  id: string;
  /** `task`, `chat` or `doc`. */
  kind: string;
  /** A task id, a chat narrow such as `stream/procurement/topic/Calder`, or a page id. */
  target: string;
  title: string;
  /** The app path that opens it. */
  url: string;
  detail: string | null;
  created_by: Person | null;
  created_at: string;
}

/**
 * `kind`: `task`, `chat` or `doc`. `title` (`#[serde(default)] Option<String>`): what the link shows; a doc page's
 * own title when empty.
 */
export const LinkWriteSchema = serde(
  z.strictObject({
    kind: z.string().describe("`task`, `chat` or `doc`."),
    target: z.string(),
    title: serde(z.string().nullish(), { default: true }).describe(
      "What the link shows; a doc page's own title when empty.",
    ),
  }),
  { name: "LinkWrite" },
);
export type LinkWrite = z.output<typeof LinkWriteSchema>;

/** The app path of a link target. */
export function targetUrl(kind: string, target: string): string {
  switch (kind) {
    case "doc":
      return `/docs/pages/${formSegment(target)}`;
    case "task":
      return `/tasks/${formSegment(target)}`;
    default:
      return `/chat/${target.split("/").map(formSegment).join("/")}`;
  }
}

function detail(kind: string): string {
  switch (kind) {
    case "doc":
      return "Doc";
    case "task":
      return "Task";
    default:
      return "Chat";
  }
}

function trimSlashes(text: string): string {
  return text.replace(/^\/+|\/+$/g, "");
}

/** The checked kind and target, or field errors. */
export function checked(body: LinkWrite): [string, string] {
  const kind = body.kind.trim();
  if (!["task", "chat", "doc"].includes(kind)) throw ErpError.field("kind", "use task, chat or doc");
  const target = trimSlashes(body.target.trim());
  if (target === "") throw ErpError.field("target", "is required");
  if (kind === "doc" && uuidParse(target) === null) throw ErpError.field("target", "a doc page id");
  if (kind === "task" && target.includes("/")) throw ErpError.field("target", "a task id");
  return [kind, target];
}

/** A uuid as `Uuid::parse_str` takes it, lowercase hyphenated; null when not one. */
function uuidParse(input: string): string | null {
  const parsed = parseUuid(input);
  return typeof parsed === "string" ? parsed : null;
}

type Row = {
  id: string;
  target_kind: string;
  target_id: string;
  title: string | null;
  created_at: string;
  email: string | null;
  name: string | null;
};

/** chrono's `to_rfc3339_opts(SecondsFormat::Secs, true)` of a timestamp in chrono's text: whole seconds and `Z`. */
function seconds(chrono: string): string {
  const whole = Temporal.Instant.from(chrono).round({ smallestUnit: "second", roundingMode: "floor" });
  return timestampFromNanos(whole.epochNanoseconds);
}

function link(row: Row): Link {
  const kind = row.target_kind;
  const target = row.target_id;
  const title = row.title !== null && row.title.trim() !== "" ? row.title : target;
  const createdBy =
    row.email === null
      ? null
      : { email: row.email, name: row.name !== null && row.name.trim() !== "" ? row.name : row.email };
  return {
    id: row.id,
    kind,
    target,
    title,
    url: targetUrl(kind, target),
    detail: detail(kind),
    created_by: createdBy,
    created_at: seconds(row.created_at),
  };
}

/** The document must exist and the caller must see it in the books. */
async function visible(state: AppState, actor: Actor, kind: Kind, id: string): Promise<void> {
  await withSession(state, actor, async (session) => {
    await session.frappe.get(kindDoctype(kind), id);
  });
}

const SELECT =
  "SELECT l.id, l.target_kind, l.target_id, l.title, l.created_at, p.email, p.name " +
  "FROM omz.erp_links l LEFT JOIN omz.people p ON p.id = l.created_by ";

async function linksList(state: AppState, c: HonoContext): Promise<Response> {
  const actor = actorOf(c);
  const [doctype, id] = pathTuple(c, [["doctype", "string"], ["id", "string"]]);
  requirePermission(actor, READ);
  const kind = pathKind(doctype);
  await visible(state, actor, kind, id);
  const rows = (await state
    .db()
    .sql
    .unsafe(`${SELECT}WHERE l.doctype = $1 AND l.docname = $2 ORDER BY l.created_at DESC, l.id DESC`, [
      kindDoctype(kind),
      id,
    ])) as unknown as Row[];
  const page: Items<Link> = { items: rows.map(link), next_cursor: null };
  return c.json(page);
}

/** A doc page's title, for links made without one. */
async function pageTitle(state: AppState, page: string): Promise<string | null> {
  const id = uuidParse(page);
  if (id === null) return null;
  const pool = state.db().sql;
  try {
    const rows = (await pool.unsafe("SELECT title FROM omz.docs_pages WHERE id = $1", [id])) as unknown as Array<{
      title: string;
    }>;
    return rows[0]?.title ?? null;
  } catch {
    return null;
  }
}

/** The email of a signed-in person, as `Actor::User { email, .. }` holds it. */
function userEmail(actor: Actor): string | null {
  return actor.data.kind === "user" ? actor.data.email : null;
}

async function linksCreate(state: AppState, c: HonoContext): Promise<Response> {
  const actor = actorOf(c);
  const [doctype, id] = pathTuple(c, [["doctype", "string"], ["id", "string"]]);
  const body: LinkWrite = await jsonBody(c, LinkWriteSchema);
  requirePermission(actor, WRITE);
  const kind = pathKind(doctype);
  const [targetKind, target] = checked(body);
  await visible(state, actor, kind, id);
  let title = body.title == null ? null : body.title.trim();
  if (title === "") title = null;
  if (title === null && targetKind === "doc") title = await pageTitle(state, target);
  const linkId = newId();
  const row = await state
    .db()
    .sql
    .begin(async (tx: Tx) => {
      const made = await tx.unsafe(
        "INSERT INTO omz.erp_links (id, doctype, docname, target_kind, target_id, title, created_by) " +
          "VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (doctype, docname, target_kind, target_id) DO NOTHING",
        [linkId, kindDoctype(kind), id, targetKind, target, title, actor.person() ?? null],
      );
      if (made.count === 0) {
        throw ErpError.fromCore(
          OmzError.conflict("already_exists", `${kindLabel(kind)} ${id} already links to that ${targetKind}`),
        );
      }
      await audit.record(tx, actor, "erp.link_created", `erp:${kindSlug(kind)}:${id}`, {
        kind: targetKind,
        link: linkId,
        target,
      });
      const found = (await tx.unsafe(`${SELECT}WHERE l.id = $1`, [linkId])) as unknown as Row[];
      const first = found[0];
      if (first === undefined) throw OmzError.notFound("record");
      return first;
    });
  const found = link(row);
  const email = userEmail(actor);
  if (found.created_by === null && email !== null) {
    const known = await names(state, [email]);
    found.created_by = { email, name: known.get(asciiLower(email)) ?? email };
  }
  return c.json(found);
}

async function linksDelete(state: AppState, c: HonoContext): Promise<Response> {
  const actor = actorOf(c);
  const [doctype, id, linkId] = pathTuple(c, [
    ["doctype", "string"],
    ["id", "string"],
    ["link", "uuid"],
  ]);
  requirePermission(actor, WRITE);
  const kind = pathKind(doctype);
  await state
    .db()
    .sql
    .begin(async (tx: Tx) => {
      const gone = await tx.unsafe("DELETE FROM omz.erp_links WHERE id = $1 AND doctype = $2 AND docname = $3", [
        linkId,
        kindDoctype(kind),
        id,
      ]);
      if (gone.count === 0) throw ErpError.fromCore(OmzError.notFound("link"));
      await audit.record(tx, actor, "erp.link_deleted", `erp:${kindSlug(kind)}:${id}`, { link: linkId });
    });
  return c.body(null, 204);
}
