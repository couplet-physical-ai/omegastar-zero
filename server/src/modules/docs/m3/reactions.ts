/**
 * Reactions: one emoji per person per target (a page or a comment), at comment level on the target's page.
 * Each change is one transaction with its audit row (ids only, never the emoji); a repeat changes nothing.
 */

import type { Context } from "hono";
import { z } from "zod";

import {
  type AppState,
  type Executor,
  type OmzEnv,
  OmzError,
  json,
  readJson,
  readQuery,
  serde,
} from "../../../core/index.ts";

import { Caller, Level } from "../caller.ts";
import { page as pageAccess, pageIn } from "../db/acl.ts";
import { audit, begin } from "../db/index.ts";
import { serdeUuid } from "../db/schemas.ts";
import { publishComment, publishPage, spaceOf } from "../events.ts";
import { commentNotFound, locate } from "./comments/index.ts";

const MAX_EMOJI_CHARS = 64;

/** One emoji on a target: how many people chose it and whether you did. */
export interface Reaction {
  emoji: string;
  count: number;
  mine: boolean;
}

export type TargetKind = "page" | "comment";

export const TargetKind = {
  Page: "page",
  Comment: "comment",

  asStr(kind: TargetKind): string {
    return kind;
  },
} as const;

export interface ReactionIn {
  target_kind: TargetKind;
  target_id: string;
  /** 1-64 characters, no whitespace or control characters. */
  emoji: string;
}

/** A target's reactions after the change. */
export interface Reactions {
  target_kind: TargetKind;
  target_id: string;
  reactions: Reaction[];
}

/** `ReactionIn` with `deny_unknown_fields`, as a JSON body or a query string. */
export const ReactionInSchema = serde(
  z.strictObject({
    target_kind: serde(z.enum(["page", "comment"]), { name: "TargetKind" }),
    target_id: serdeUuid(),
    emoji: z.string(),
  }),
  { name: "ReactionIn" },
);

/** `PUT /api/v1/docs/reactions` (`docs.reaction_add`). */
export async function reactionAdd(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const input: ReactionIn = await readJson(c, ReactionInSchema);
  caller.write();
  return json(c, await change(state, caller, input, Change.Add));
}

/** `DELETE /api/v1/docs/reactions` (`docs.reaction_remove`). */
export async function reactionRemove(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const input: ReactionIn = await readQuery(c, ReactionInSchema);
  caller.write();
  return json(c, await change(state, caller, input, Change.Remove));
}

/** The emoji rule: 1-64 characters, none of them whitespace or control characters. */
export function checkEmoji(emoji: string): void {
  const chars = Array.from(emoji);
  if (chars.length >= 1 && chars.length <= MAX_EMOJI_CHARS && !/[\s\p{Cc}]/u.test(emoji)) {
    return;
  }
  throw OmzError.badRequest("bad_request", `emoji must be 1-${MAX_EMOJI_CHARS} characters without spaces`);
}

/** Adding or removing a reaction. */
export type Change = "Add" | "Remove";

export const Change = {
  Add: "Add",
  Remove: "Remove",

  action(how: Change): string {
    return how === "Add" ? "doc_reaction.added" : "doc_reaction.removed";
  },
} as const;

/** The page a reaction's target sits on, needing comment access to it. */
async function targetPage(state: AppState, caller: Caller, input: ReactionIn): Promise<string> {
  switch (input.target_kind) {
    case "page": {
      (await pageAccess(state, caller, input.target_id)).require(Level.Comment);
      return input.target_id;
    }
    case "comment": {
      const at = await locate(state, caller, input.target_id);
      at.access.require(Level.Comment);
      return at.page_id;
    }
  }
}

/** Adds or removes the caller's reaction; returns the target's reactions. */
export async function change(state: AppState, caller: Caller, input: ReactionIn, how: Change): Promise<Reactions> {
  checkEmoji(input.emoji);
  const page = await targetPage(state, caller, input);
  const { changed, all } = await begin(state, async (tx) => {
    (await pageIn(tx, caller, page)).require(Level.Comment);
    if (input.target_kind === TargetKind.Comment) {
      const live = await tx.unsafe(
        "SELECT id FROM omz.docs_comments WHERE id = $1 AND deleted_at IS NULL FOR SHARE",
        [input.target_id],
      );
      if (live.length === 0) {
        throw commentNotFound();
      }
    }
    const result =
      how === Change.Add
        ? await tx.unsafe(
            "INSERT INTO omz.docs_reactions (target_kind, target_id, page_id, person_id, emoji) " +
              "VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING",
            [TargetKind.asStr(input.target_kind), input.target_id, page, caller.personId(), input.emoji],
          )
        : await tx.unsafe(
            "DELETE FROM omz.docs_reactions " +
              "WHERE target_kind = $1 AND target_id = $2 AND person_id = $3 AND emoji = $4",
            [TargetKind.asStr(input.target_kind), input.target_id, caller.personId(), input.emoji],
          );
    const count = result.count;
    if (count > 0) {
      const action = Change.action(how);
      const data: Record<string, unknown> = { page_id: page };
      const target = `${TargetKind.asStr(input.target_kind)}:${input.target_id}`;
      await audit(tx, caller, action, target, data);
    }
    const shown = await summaries(tx, caller, input.target_kind, [input.target_id]);
    return { changed: count, all: shown };
  });
  if (changed > 0) {
    await publish(state, page, input);
  }
  return {
    target_kind: input.target_kind,
    target_id: input.target_id,
    reactions: all.get(input.target_id) ?? [],
  };
}

async function publish(state: AppState, page: string, input: ReactionIn): Promise<void> {
  if (input.target_kind === TargetKind.Page) {
    const space = await spaceOf(state, page);
    if (space !== null && space !== undefined) {
      publishPage(state, page, space, "reaction");
    }
    return;
  }
  let thread: string | null = null;
  try {
    const rows = (await state
      .db()
      .sql.unsafe("SELECT thread_id FROM omz.docs_comments WHERE id = $1", [input.target_id])
      .values()) as unknown as [string][];
    thread = rows[0]?.[0] ?? null;
  } catch {
    thread = null;
  }
  if (thread !== null) {
    publishComment(state, page, input.target_id, thread, "reaction");
  }
}

/** Each comment's reactions, in the order first chosen. */
export async function forComments(
  conn: Executor,
  caller: Caller,
  ids: readonly string[],
): Promise<Map<string, Reaction[]>> {
  return summaries(conn, caller, TargetKind.Comment, ids);
}

async function summaries(
  conn: Executor,
  caller: Caller,
  kind: TargetKind,
  ids: readonly string[],
): Promise<Map<string, Reaction[]>> {
  const rows = (await conn
    .unsafe(
      "SELECT target_id, emoji, count(*), bool_or(person_id = $3) FROM omz.docs_reactions " +
        "WHERE target_kind = $1 AND target_id = ANY($2) " +
        "GROUP BY target_id, emoji ORDER BY target_id, min(created_at), emoji",
      [TargetKind.asStr(kind), [...ids], caller.personId()],
    )
    .values()) as unknown as [string, string, number, boolean][];
  const out = new Map<string, Reaction[]>();
  for (const [target, emoji, count, mine] of rows) {
    let list = out.get(target);
    if (list === undefined) {
      list = [];
      out.set(target, list);
    }
    list.push({ emoji, count: Number(count), mine });
  }
  return out;
}
