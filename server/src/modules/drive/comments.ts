/**
 * Comments on files and folders: OMZ's own, kept in `omz.drive_comments` by the engine's item id, since the engine
 * has none. Whoever can read the item reads and adds comments; only the author edits, the author or an admin
 * deletes. A comment tells the people it newly mentions who can read the item.
 */

import { type Context, Hono } from "hono";

import { type AppState, OmzError, type OmzEnv, audit, jsonBody, newId, pathParam } from "../../core/index.ts";
import { asPerson } from "./backend.ts";
import { type Call, call, nameOf } from "./context.ts";
import * as live from "./live.ts";
import { ADMIN, BASE, type DriveComment, MAX_COMMENT, NewComment, READ, WRITE } from "./model.ts";
import { itemUrl, tell } from "./notices.ts";

type Ctx = Context<OmzEnv>;

interface Row {
  id: string;
  item_id: string;
  author_id: string | null;
  author_name: string;
  body: string;
  mentioned: string[];
  created_at: string;
  edited_at: string | null;
}

const COLUMNS =
  "id::text AS id, item_id, author_id::text AS author_id, author_name, body, mentioned::text[] AS mentioned, " +
  `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at, ` +
  `to_char(edited_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS edited_at`;

function view(row: Row): DriveComment {
  return {
    id: row.id,
    item_id: row.item_id,
    author_id: row.author_id,
    author_name: row.author_name,
    body: row.body,
    created_at: row.created_at,
    edited_at: row.edited_at,
  };
}

/** The body as given; 400 `invalid_body` on `body` unless it has 1 to 10 000 characters. */
export function checkBody(body: string): string {
  const length = [...body.trim()].length;
  if (length === 0 || [...body].length > MAX_COMMENT) {
    throw OmzError.field("invalid_body", "body", `Write 1 to ${MAX_COMMENT} characters.`);
  }
  return body;
}

export function comments(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  const at = `${BASE}/items/:id/comments`;
  app.get(at, (c) => list(c, state));
  app.post(at, (c) => create(c, state));
  app.patch(`${at}/:comment`, (c) => update(c, state));
  app.delete(`${at}/:comment`, (c) => remove(c, state));
  return app;
}

function itemId(c: Ctx): string {
  return pathParam(c, "id");
}

async function list(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, READ);
  const item = itemId(c);
  await x.backend.item(x.who, item, x.signal);
  const rows = await state.db().sql.unsafe<Row[]>(`SELECT ${COLUMNS} FROM omz.drive_comments WHERE item_id = $1 ORDER BY id`, [item]);
  const { pageOf } = await import("./api.ts");
  return c.json(pageOf(rows.map(view), c));
}

/** People the body mentions who are active and can read the item. */
async function readers(x: Call, item: string, people: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const person of people) {
    if (person === x.person) continue;
    const rows = await x.state.db().sql.unsafe<{ active: boolean }[]>("SELECT active FROM omz.people WHERE id::text = $1", [person]);
    if (rows[0]?.active !== true) continue;
    try {
      await x.backend.item(asPerson(person), item);
      out.push(person);
    } catch {
      // They cannot read it, so they are not told.
    }
  }
  return out;
}

async function notifyMentions(x: Call, item: string, people: readonly string[], body: string): Promise<void> {
  if (people.length === 0) return;
  const told = await readers(x, item, people);
  if (told.length === 0) return;
  const name = await x.backend
    .item(x.who, item)
    .then((found) => found.name)
    .catch(() => "a file");
  const { markup } = await import("../mentions/index.ts");
  await tell(x.state, told, {
    kind: "drive.mention",
    title: `${await nameOf(x.state, x.person)} mentioned you on ${name}`,
    body: markup.plain(body).slice(0, 300),
    url: itemUrl(item),
    item_id: item,
    actor: x.person,
  });
}

async function create(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const item = itemId(c);
  const found = await x.backend.item(x.who, item);
  const body = checkBody((await jsonBody(c, NewComment)).body);
  const { mentioned } = await import("./api.ts");
  const people = mentioned(body);
  const rows = await state.db().sql.unsafe<Row[]>(
    "INSERT INTO omz.drive_comments (id, item_id, author_id, author_name, body, mentioned) VALUES ($1, $2, $3, $4, $5, $6::uuid[]) " +
      `RETURNING ${COLUMNS}`,
    [newId(), item, x.person, await nameOf(state, x.person), body, people],
  );
  const row = rows[0] as Row;
  await audit.record(state.db().sql, x.actor, "drive.comments_create", `drive_comment:${row.id}`, { item_id: item });
  await notifyMentions(x, item, people, body);
  live.publish({ kind: "comments", drive_id: found.drive_id, item_id: item });
  return c.json(view(row), 201);
}

async function own(x: Call, c: Ctx): Promise<Row> {
  const rows = await x.state
    .db()
    .sql.unsafe<Row[]>(`SELECT ${COLUMNS} FROM omz.drive_comments WHERE id::text = $1 AND item_id = $2`, [
      pathParam(c, "comment").toLowerCase(),
      itemId(c),
    ]);
  const row = rows[0];
  if (row === undefined) throw OmzError.notFound("comment");
  return row;
}

async function update(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const item = itemId(c);
  const found = await x.backend.item(x.who, item);
  const row = await own(x, c);
  if (row.author_id !== x.person) throw OmzError.forbidden("drive:write (only the author edits a comment)");
  const body = checkBody((await jsonBody(c, NewComment)).body);
  const { mentioned } = await import("./api.ts");
  const people = mentioned(body);
  const added = people.filter((person) => !row.mentioned.includes(person));
  const rows = await state.db().sql.unsafe<Row[]>(
    `UPDATE omz.drive_comments SET body = $2, mentioned = $3::uuid[], edited_at = now() WHERE id::text = $1 RETURNING ${COLUMNS}`,
    [row.id, body, [...new Set([...row.mentioned, ...people])]],
  );
  await audit.record(state.db().sql, x.actor, "drive.comments_update", `drive_comment:${row.id}`, { item_id: item });
  await notifyMentions(x, item, added, body);
  live.publish({ kind: "comments", drive_id: found.drive_id, item_id: item });
  return c.json(view(rows[0] as Row));
}

async function remove(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const item = itemId(c);
  const row = await own(x, c);
  if (row.author_id !== x.person) x.actor.require(ADMIN);
  else await x.backend.item(x.who, item);
  await state.db().sql.unsafe("DELETE FROM omz.drive_comments WHERE id::text = $1", [row.id]);
  await audit.record(state.db().sql, x.actor, "drive.comments_delete", `drive_comment:${row.id}`, { item_id: item });
  live.publish({ kind: "comments", drive_id: null, item_id: item }, [x.person]);
  return c.body(null, 204);
}
