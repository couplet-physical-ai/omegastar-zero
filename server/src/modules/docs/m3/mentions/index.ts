/**
 * Mentions: the people a page body (its `mention` nodes) or a comment (`@[Name](person:<uuid>)`) names by id,
 * the `docs_mentions` rows that remember them, and the `mention` notifications only new rows send.
 * A re-save that keeps a mention adds no row, so nobody is told twice.
 */

import type { AppState, Executor } from "../../../../core/index.ts";
import { type Doc, mentions as named, People, toText } from "../../../../lib/docmodel/index.ts";
import { markup } from "../../../mentions/index.ts";

import type { Caller } from "../../caller.ts";
import { pageIn } from "../../db/acl.ts";
import { begin, type Tx } from "../../db/index.ts";
import { visibleIds } from "../../principals.ts";
import { announce, excerpt, insertIn, Kind, Outgoing, prepare } from "../notify/index.ts";

/**
 * The people a comment names by id, each once in order:
 * its markdown's `@[Name](person:<uuid>)` markup, then its body's mention nodes.
 */
export function commentPeople(markdown: string | null, doc: Doc): string[] {
  const out: string[] = markdown === null ? [] : [...markup.people(markdown)];
  for (const id of named(doc)) {
    if (!out.includes(id)) {
      out.push(id);
    }
  }
  return out;
}

/**
 * The People lookup for `addresses` (trimmed, lower case): the active holder's id for each,
 * and every address a person row holds.
 */
export async function peopleFor(state: AppState, addresses: readonly string[]): Promise<People> {
  const people = People.default();
  if (addresses.length === 0) {
    return people;
  }
  const rows = (await state
    .db()
    .sql.unsafe("SELECT id, lower(email), active FROM omz.people WHERE lower(email) = ANY($1)", [
      [...addresses],
    ])
    .values()) as unknown as [string, string, boolean][];
  for (const [id, email, active] of rows) {
    if (active) {
      people.ids.set(email, id);
    }
    people.known.add(email);
  }
  return people;
}

/**
 * Makes the body rows of `page` name exactly the active people `doc` mentions:
 * rows of people it stops naming go, people it newly names get one. Returns those added, the only ones to tell.
 */
export async function syncBody(tx: Tx, caller: Caller, page: string, doc: Doc): Promise<string[]> {
  return syncBodyNamed(tx, caller, page, named(doc));
}

/** [`syncBody`] with the people the body names already read (`mentions(doc)`, in a blocking-pool task). */
export async function syncBodyNamed(tx: Tx, caller: Caller, page: string, ids: string[]): Promise<string[]> {
  await tx.unsafe(
    "DELETE FROM omz.docs_mentions WHERE page_id = $1 AND comment_id IS NULL AND NOT (person_id = ANY($2))",
    [page, ids],
  );
  const active = await visibleIds(tx, ids);
  const added = (
    (await tx
      .unsafe(
        "INSERT INTO omz.docs_mentions (page_id, person_id, mentioned_by, api_key_id, via_agent) " +
          "SELECT $1, p, $3, $4, $5 FROM unnest($2::uuid[]) p " +
          "WHERE NOT EXISTS (SELECT 1 FROM omz.docs_mentions m " +
          "WHERE m.page_id = $1 AND m.comment_id IS NULL AND m.person_id = p) " +
          "ON CONFLICT DO NOTHING RETURNING person_id",
        [page, active, caller.personId(), caller.apiKeyId(), caller.viaAgent()],
      )
      .values()) as unknown as [string][]
  ).map(([id]) => id);
  return inOrder(ids, added);
}

/** [`syncBody`] for comment `comment` on `page`, naming `ids`. */
export async function syncComment(
  conn: Executor,
  caller: Caller,
  [page, comment]: [string, string],
  ids: readonly string[],
): Promise<string[]> {
  await conn.unsafe("DELETE FROM omz.docs_mentions WHERE comment_id = $1 AND NOT (person_id = ANY($2))", [
    comment,
    [...ids],
  ]);
  const active = await visibleIds(conn, ids);
  const added = (
    (await conn
      .unsafe(
        "INSERT INTO omz.docs_mentions (page_id, comment_id, person_id, mentioned_by, api_key_id, via_agent) " +
          "SELECT $1, $2, p, $4, $5, $6 FROM unnest($3::uuid[]) p " +
          "ON CONFLICT DO NOTHING RETURNING person_id",
        [page, comment, active, caller.personId(), caller.apiKeyId(), caller.viaAgent()],
      )
      .values()) as unknown as [string][]
  ).map(([id]) => id);
  return inOrder(ids, added);
}

/** The members of `added` in the order `ids` names them. */
export function inOrder(ids: readonly string[], added: readonly string[]): string[] {
  return ids.filter((id) => added.includes(id));
}

/** People told of a mention in `page`'s body within the last hour, whom a retype does not tell again. */
async function toldLately(state: AppState, page: string): Promise<string[]> {
  const rows = (await state
    .db()
    .sql.unsafe(
      "SELECT DISTINCT person_id FROM omz.notify_inbox WHERE kind = 'docs.mention' AND data ->> 'page_id' = $1 " +
        "AND data ->> 'comment_id' IS NULL AND created_at > now() - interval '1 hour'",
      [page],
    )
    .values()) as unknown as [string][];
  return rows.map(([id]) => id);
}

/**
 * After a save of page `page` by `caller`, the body rows follow `doc`.
 * The people it newly mentions who can view the page are told, at most once an hour and never the caller.
 * Derive calls it with the content it stored. Returns how many were told.
 */
export async function bodySaved(state: AppState, caller: Caller, page: string, doc: Doc): Promise<number> {
  return bodySavedNamed(state, caller, page, toText(doc), named(doc));
}

/**
 * [`bodySaved`] with the body's text (`to_text(doc)`) and mentioned people (`mentions(doc)`) already read.
 * This avoids walking the document on the event loop after a blocking-pool write.
 */
export async function bodySavedNamed(
  state: AppState,
  caller: Caller,
  page: string,
  text: string,
  ids: string[],
): Promise<number> {
  const context = excerpt(text);
  const items = ids.map((person) => {
    const item = Outgoing.new(person, Kind.Mention, page);
    item.excerpt = context;
    return item;
  });
  const plan = await prepare(state, [caller.personId()], items);
  const lately = await toldLately(state, page);
  const sent = await begin(state, async (tx) => {
    await pageIn(tx, caller, page);
    const added = await syncBodyNamed(tx, caller, page, ids);
    plan.retain((item) => added.includes(item.person_id) && !lately.includes(item.person_id));
    return insertIn(tx, caller, plan);
  });
  await announce(state, caller.personId(), sent);
  return sent.length;
}
