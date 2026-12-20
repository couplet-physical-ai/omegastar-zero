import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import { type Actor, type AppState, ListQuery, type OmzEnv, newId, onError } from "../../../core/index.ts";
import { type Doc, fromMarkdown } from "../../../lib/docmodel/index.ts";
import { Level } from "../caller.ts";
import * as db from "../db/index.ts";
import * as acl from "../db/acl.ts";
import * as grants from "../db/grants.ts";
import { personKey } from "../principals.ts";
import * as share from "../share.ts";
import * as watch from "../watch.ts";
import * as accessRequests from "./access_requests/index.ts";
import type { AskIn } from "./access_requests/index.ts";
import * as commentReads from "./comment_reads.ts";
import { CommentFilter } from "./comment_reads.ts";
import * as comments from "./comments/index.ts";
import { type Comment, CommentKind, type NewComment } from "./comments/index.ts";
import { replacesV1, routes } from "./index.ts";
import * as mentions from "./mentions/index.ts";
import * as notify from "./notify/index.ts";
import { ADA, type Any, BOB, CAROL, Fixture, GONE, code, failure, pageComment, user } from "./pg_tests_fixture.ts";
import * as reactions from "./reactions.ts";
import { Change, type ReactionIn, TargetKind } from "./reactions.ts";

type Json = unknown;

function mention(id: string, name: string): string {
  return `@[${name}](person:${id})`;
}

const NONE: [string, Json][] = [];

/** `CommentFilter::default()`: every kind, resolved and open alike (what `parse(None, None)` gives). */
const DEFAULT_FILTER = CommentFilter.parse(null, null);

function replyTo(parent: string, body: string): NewComment {
  return { ...pageComment(body), kind: null, parent_id: parent };
}

/** Ada's inline thread on the page with Bob's reply. */
async function thread(fx: Fixture): Promise<[Comment, Comment]> {
  const anchor = {
    start: { type: null, tname: null, item: { client: 4, clock: 9, x: 0 }, assoc: 0 },
    end: null,
    quote: "Plan",
    blockId: "blk_001",
  };
  const inline: NewComment = { ...pageComment("about this"), kind: CommentKind.Inline, anchor };
  const root = await comments.create(fx.state, await fx.caller(ADA), fx.page, inline);
  const reply = await comments.create(fx.state, await fx.caller(BOB), fx.page, replyTo(root.id, "agreed"));
  return [root, reply];
}

async function pending(fx: Fixture): Promise<string[]> {
  const rows = (await fx.state
    .db()
    .pool()
    .unsafe("SELECT id FROM omz.docs_access_requests WHERE status = 'pending' ORDER BY id")) as unknown as {
    id: string;
  }[];
  return rows.map((row) => row.id);
}

async function saved(fx: Fixture, who: string, doc: Doc): Promise<number> {
  return mentions.bodySaved(fx.state, await fx.caller(who), fx.page, doc);
}

async function aclOf(fx: Fixture): Promise<string> {
  const rows = (await fx.state
    .db()
    .pool()
    .unsafe("SELECT acl_id FROM omz.docs_pages WHERE id = $1", [fx.page])) as unknown as { acl_id: string }[];
  return rows[0]!.acl_id;
}

/** Runs `body` on a fresh fixture and drops its database afterwards (Rust: `let Some(fx) = … else { return }` … `fx.close()`). */
async function withFixture(body: (fx: Fixture) => Promise<void>): Promise<void> {
  const fx = await Fixture.create();
  if (fx === null) return;
  try {
    await body(fx);
  } finally {
    await fx.close();
  }
}

/** A comment body that mentions `email`. */
function mentionOf(email: string): NewComment["body"] {
  return {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "see " },
          { type: "mention", attrs: { id: null, email, label: "Someone" } },
        ],
      },
    ],
  };
}

/** An access request for `level` with no message. */
function ask(level: Level): AskIn {
  return { level, message: "" };
}

/** An access request for `level` with a message to trim. */
function askReview(level: Level): AskIn {
  return { level, message: "  for the review  " };
}

const TIMEOUT = 60_000; // ms

describe("m3 pg", () => {
  test(
    "comment mentions reach readers once and never the writer",
    () =>
      withFixture(async (fx) => {
        const [ada, bob] = [await fx.caller(ADA), await fx.caller(BOB)];
        const text = `${mention(BOB, "Bob")} and ${mention(CAROL, "Carol")} and ${mention(ADA, "Ada")} and ${mention(GONE, "Gone")}, please look`;
        const root = await comments.create(fx.state, ada, fx.page, pageComment(text));
        expect(root.markdown).toContain(mention(BOB, "Bob"));
        const told = await fx.inbox(BOB, "docs.mention");
        expect(told.length).toBe(1);
        const [title, data] = told[0]!;
        expect(title).toBe("Ada mentioned you in a comment on Plan");
        expect(data.page_id).toEqual(fx.page);
        expect(data.space_key).toBe("ENG");
        expect(data.comment_id).toEqual(root.id);
        expect(data.thread_id).toEqual(root.id);
        expect(await fx.inboxTotal(CAROL)).toBe(0); // Carol cannot view the page
        expect(await fx.inboxTotal(ADA)).toBe(0); // the writer is never told
        expect(await fx.inboxTotal(GONE)).toBe(0);
        expect(await fx.sentAudits()).toEqual([{ count: 1, kinds: ["mention"] }]);
        const edited = await comments.update(fx.state, ada, root.id, `${text}!`);
        expect(edited.edited_at).not.toBeNull();
        expect(edited.edited_at).not.toBeUndefined();
        // a kept mention is not sent again
        expect((await fx.inbox(BOB, "docs.mention")).length).toBe(1);
        expect((await fx.sentAudits()).length).toBe(1);
        const refused = comments.update(fx.state, bob, root.id, "mine now");
        expect(await code(refused)).toBe("docs_comment_author_only");
        expect(await fx.audits("doc_comment.created")).toBe(1);
        expect(await fx.audits("doc_comment.updated")).toBe(1);
        const carol = await fx.caller(CAROL);
        const hidden = comments.create(fx.state, carol, fx.page, pageComment("hi"));
        expect(await code(hidden)).toBe("not_found");
      }),
    TIMEOUT,
  );

  test(
    "a comment address is stored as the id",
    () =>
      withFixture(async (fx) => {
        const ada = await fx.caller(ADA);
        const sent: NewComment = { ...pageComment(""), body: mentionOf(" BOB@example.org ") };
        const made = await comments.create(fx.state, ada, fx.page, sent);
        expect(JSON.stringify(made.body)).not.toContain("example.org");
        expect(made.markdown).toContain(`person:${BOB}`);
        expect((await fx.inbox(BOB, "docs.mention")).length).toBe(1);
        const gone: NewComment = { ...pageComment(""), body: mentionOf("gone@example.org") };
        const kept = await comments.create(fx.state, ada, fx.page, gone);
        expect(JSON.stringify(kept.body)).not.toContain("example.org");
        expect(await fx.inboxTotal(GONE)).toBe(0); // an inactive holder is nobody
        const stored = (
          (await fx.state
            .db()
            .pool()
            .unsafe("SELECT body_json::text FROM omz.docs_comments ORDER BY id")) as unknown as {
            body_json: string;
          }[]
        ).map((row) => row.body_json);
        expect(stored.every((body) => !body.includes("example.org"))).toBe(true);
      }),
    TIMEOUT,
  );

  test(
    "replies tell the thread and a mention wins",
    () =>
      withFixture(async (fx) => {
        const [ada, bob] = [await fx.caller(ADA), await fx.caller(BOB)];
        const root = await comments.create(fx.state, ada, fx.page, pageComment("start"));
        const reply = await comments.create(
          fx.state,
          bob,
          fx.page,
          replyTo(root.id, `Done, ${mention(ADA, "Ada")}`),
        );
        expect(reply.thread_id).toBe(root.id);
        expect(reply.kind).toBe("page");
        // a mention beats the reply notice
        expect((await fx.inbox(ADA, "docs.mention")).length).toBe(1);
        expect(await fx.inbox(ADA, "docs.comment")).toEqual(NONE);
        await comments.create(fx.state, bob, fx.page, replyTo(reply.id, "one more"));
        const replies = await fx.inbox(ADA, "docs.comment");
        expect(replies.length).toBe(1);
        expect(replies[0]![0]).toBe("Bob replied on Plan");
        expect(replies[0]![1].docs_kind).toBe("reply");
        expect(await fx.inboxTotal(BOB)).toBe(0);
      }),
    TIMEOUT,
  );

  test(
    "page body mentions tell people newly named who can view",
    () =>
      withFixture(async (fx) => {
        const both = fromMarkdown(`Plan for ${mention(BOB, "Bob")} and ${mention(CAROL, "Carol")}`);
        expect(await saved(fx, ADA, both)).toBe(1);
        expect((await fx.inbox(BOB, "docs.mention"))[0]![0]).toBe("Ada mentioned you in Plan");
        expect(await fx.bodies(BOB)).toEqual(["Plan for @Bob and @Carol"]);
        expect(await fx.inboxTotal(CAROL)).toBe(0); // Carol cannot view the page
        expect(await saved(fx, ADA, both)).toBe(0); // a re-save
        expect((await fx.inbox(BOB, "docs.mention")).length).toBe(1);
        const pool = fx.state.db().pool();
        const rows = async () =>
          (
            (await pool.unsafe(
              "SELECT person_id FROM omz.docs_mentions WHERE comment_id IS NULL ORDER BY person_id",
            )) as unknown as { person_id: string }[]
          ).map((row) => row.person_id);
        expect(await rows()).toEqual([BOB, CAROL]);
        const none = fromMarkdown("Plan for nobody");
        expect(await saved(fx, ADA, none)).toBe(0);
        expect(await rows()).toEqual([]);
        expect(await saved(fx, ADA, both)).toBe(0); // a retype in the hour
        expect(await rows()).toEqual([BOB, CAROL]);
        await pool.unsafe("UPDATE omz.notify_inbox SET created_at = now() - interval '61 minutes'");
        await saved(fx, ADA, none);
        expect(await saved(fx, ADA, both)).toBe(1);
        // named again after the hour
        expect((await fx.inbox(BOB, "docs.mention")).length).toBe(2);
        const refused = mentions.bodySaved(fx.state, await fx.caller(CAROL), fx.page, both);
        expect(await code(refused)).toBe("not_found");
        expect(await saved(fx, BOB, both)).toBe(0);
      }),
    TIMEOUT,
  );

  test(
    "shares reach people newly granted and only once",
    () =>
      withFixture(async (fx) => {
        const ada = await fx.caller(ADA);
        const pool = fx.state.db().pool();
        const aclId = await aclOf(fx);
        const before: [string, Level][] = [
          [personKey(ADA), Level.Admin],
          [personKey(BOB), Level.Comment],
        ];
        const after: [string, Level][] = [...before];
        after.push([personKey(CAROL), Level.Edit]);
        after.push([personKey(GONE), Level.View]);
        const plan = await share.plan(fx.state, ada, fx.page, share.added(before, after));
        expect(plan.items().length).toBe(1); // inactive people are dropped
        const sent = await db.begin(fx.state, async (tx) => {
          await grants.replace(tx, aclId, after, ADA);
          return share.insertIn(tx, ada, plan);
        });
        await notify.announce(fx.state, ADA, sent);
        const told = await fx.inbox(CAROL, "docs.share");
        expect(told.length).toBe(1);
        expect(told[0]![0]).toBe("Ada shared Plan with you");
        expect(told[0]![1].level).toBe("edit");
        expect(await share.shared(fx.state, ada, fx.page, after, after)).toBe(0);
        const onlyAda: [string, Level][] = [[personKey(ADA), Level.Admin]];
        await grants.replace(pool, aclId, onlyAda, ADA);
        const late = await share.plan(fx.state, ada, fx.page, [[CAROL, Level.View]]);
        const none = await db.begin(fx.state, async (tx) => share.insertIn(tx, ada, late));
        expect(none).toEqual([]); // no view, no share
        expect(await share.shared(fx.state, ada, fx.page, onlyAda, after)).toBe(0);
        expect((await fx.inbox(CAROL, "docs.share")).length).toBe(1);
      }),
    TIMEOUT,
  );

  test(
    "shared tells only once the grant is in",
    () =>
      withFixture(async (fx) => {
        const ada = await fx.caller(ADA);
        const pool = fx.state.db().pool();
        const aclId = await aclOf(fx);
        const onlyAda: [string, Level][] = [[personKey(ADA), Level.Admin]];
        await grants.replace(pool, aclId, onlyAda, ADA);
        const bobAdded: [string, Level][] = [
          [personKey(ADA), Level.Admin],
          [personKey(BOB), Level.View],
        ];
        let told = await share.shared(fx.state, ada, fx.page, onlyAda, bobAdded);
        expect(told).toBe(0); // Bob cannot view the page yet
        await grants.replace(pool, aclId, bobAdded, ADA);
        told = await share.shared(fx.state, ada, fx.page, onlyAda, bobAdded);
        expect(told).toBe(1);
        expect((await fx.inbox(BOB, "docs.share"))[0]![1].level).toBe("view");
      }),
    TIMEOUT,
  );

  test(
    "asking tells the admins and keeps one pending request",
    () =>
      withFixture(async (fx) => {
        const [bob, carol] = [await fx.caller(BOB), await fx.caller(CAROL)];
        await accessRequests.ask(fx.state, carol, fx.page, askReview(Level.Edit));
        await accessRequests.ask(fx.state, carol, fx.page, askReview(Level.Comment));
        await accessRequests.ask(fx.state, carol, newId(), askReview(Level.View));
        await accessRequests.ask(fx.state, bob, fx.page, askReview(Level.View));
        const refused = accessRequests.ask(fx.state, carol, fx.page, askReview(Level.Admin));
        expect(await code(refused)).toBe("bad_request");
        const full: AskIn = { level: Level.View, message: "x".repeat(accessRequests.MAX_MESSAGE_CHARS) };
        await accessRequests.ask(fx.state, bob, fx.page, full);
        const long: AskIn = { level: Level.View, message: "x".repeat(accessRequests.MAX_MESSAGE_CHARS + 1) };
        expect(await code(accessRequests.ask(fx.state, carol, fx.page, long))).toBe("bad_request");
        const asked = await fx.inbox(ADA, "docs.access_request");
        expect(asked.length).toBe(2); // each ask tells the admins
        expect(asked[0]![0]).toBe("Carol asks for edit access to Plan");
        expect(asked[0]![1].level).toBe("edit");
        expect(await fx.inboxTotal(BOB)).toBe(0); // only admins hear
        const rows = (
          (await fx.state
            .db()
            .pool()
            .unsafe("SELECT level, message, status FROM omz.docs_access_requests")) as unknown as {
            level: number;
            message: string;
            status: string;
          }[]
        ).map((row) => [row.level, row.message, row.status]);
        expect(rows).toEqual([[2, "for the review", "pending"]]);
      }),
    TIMEOUT,
  );

  test(
    "admins list the requests of their pages",
    () =>
      withFixture(async (fx) => {
        const carol = await fx.caller(CAROL);
        await accessRequests.ask(fx.state, carol, fx.page, ask(Level.Edit));
        await accessRequests.ask(fx.state, carol, fx.page, ask(Level.Comment));
        const app = router(fx.state);
        const listed = await call(app, ADA, "GET", "/api/v1/docs/access-requests", null);
        expect(listed[0]).toBe(200);
        expect(listed[1].items[0].level).toBe("comment");
        expect(listed[1].items[0].person.name).toBe("Carol");
        expect(listed[1].items[0].space_key).toBe("ENG");
        const none = await call(app, BOB, "GET", "/api/v1/docs/access-requests", null);
        expect(none[1].items).toEqual([]);
        const bad = await call(app, ADA, "GET", "/api/v1/docs/access-requests?status=old", null);
        expect(bad[0]).toBe(400);
      }),
    TIMEOUT,
  );

  test(
    "a grant lands once and tells the requester",
    () =>
      withFixture(async (fx) => {
        const [ada, carol] = [await fx.caller(ADA), await fx.caller(CAROL)];
        await accessRequests.ask(fx.state, carol, fx.page, ask(Level.Comment));
        const id = (await pending(fx))[0]!;
        const app = router(fx.state);
        const path = `/api/v1/docs/access-requests/${id}/grant`;
        expect((await call(app, BOB, "POST", path, {}))[0]).toBe(403);
        expect((await call(app, CAROL, "POST", path, {}))[0]).toBe(404);
        const granted = await call(app, ADA, "POST", path, { level: "view" });
        expect(granted[0], JSON.stringify(granted[1])).toBe(200);
        expect(granted[1].status).toBe("granted");
        expect(granted[1].level).toBe("view");
        expect(granted[1].decided_by.name).toBe("Ada");
        const told = await fx.inbox(CAROL, "docs.share");
        expect(told.length).toBe(1);
        expect(told[0]![0]).toBe("Ada gave you view access to Plan");
        expect(told[0]![1].docs_kind).toBe("access_granted");
        const seen = await acl.page(fx.state, await fx.caller(CAROL), fx.page);
        expect(seen.level).toBe(Level.View);
        expect(await code(accessRequests.grant(fx.state, ada, id, null))).toBe("docs_request_decided");
        await accessRequests.ask(fx.state, carol, fx.page, ask(Level.Edit));
        const second = (await pending(fx))[0]!;
        const refused = accessRequests.grant(fx.state, ada, second, Level.Admin);
        expect(await code(refused)).toBe("bad_request");
        const denied = await accessRequests.deny(fx.state, ada, second);
        expect(denied.status).toBe("denied");
        expect(await code(accessRequests.deny(fx.state, ada, second))).toBe("docs_request_decided");
        // a denial tells nobody
        expect((await fx.inbox(CAROL, "docs.share")).length).toBe(1);
        expect(await fx.audits("doc_access_request.created")).toBe(2);
        expect(await fx.audits("doc_access_request.granted")).toBe(1);
        expect(await fx.audits("doc_access_request.denied")).toBe(1);
        const all = await call(app, ADA, "GET", "/api/v1/docs/access-requests?status=all", null);
        expect(Array.isArray(all[1].items) ? all[1].items.length : null).toBe(2);
      }),
    TIMEOUT,
  );

  test(
    "a request from someone who left is stale",
    () =>
      withFixture(async (fx) => {
        const ada = await fx.caller(ADA);
        const pool = fx.state.db().pool();
        await pool.unsafe(
          "INSERT INTO omz.docs_access_requests (page_id, space_id, person_id, level) " +
            "SELECT id, space_id, $2, 3 FROM omz.docs_pages WHERE id = $1",
          [fx.page, GONE],
        );
        const id = (await pending(fx))[0]!;
        const stale = await failure(accessRequests.grant(fx.state, ada, id, null));
        expect(stale.body().error.code).toBe("docs_request_stale");
        expect(stale.body().error.hint).toBe(accessRequests.STALE_INACTIVE);
        expect(await pending(fx)).toEqual([id]); // nothing changed
        const bob = await fx.caller(BOB);
        expect(await code(accessRequests.grant(fx.state, bob, id, null))).toBe("docs_level_required");
        expect(await code(accessRequests.deny(fx.state, bob, id))).toBe("docs_level_required");
      }),
    TIMEOUT,
  );

  test(
    "a requester withdraws only their own pending request",
    () =>
      withFixture(async (fx) => {
        const [ada, carol] = [await fx.caller(ADA), await fx.caller(CAROL)];
        await accessRequests.ask(fx.state, carol, fx.page, ask(Level.Edit));
        const app = router(fx.state);
        const path = `/api/v1/docs/pages/${fx.page}/access-requests`;
        const byAdmin = await call(app, ADA, "DELETE", path, null);
        expect(byAdmin[0]).toBe(204);
        expect((await pending(fx)).length).toBe(1); // only the requester withdraws
        const unknown = `/api/v1/docs/pages/${newId()}/access-requests`;
        // an unknown page answers the same
        expect((await call(app, CAROL, "DELETE", unknown, null))[0]).toBe(204);
        expect((await pending(fx)).length).toBe(1);
        const withdrawn = await call(app, CAROL, "DELETE", path, null);
        expect(withdrawn[0]).toBe(204);
        expect(await pending(fx)).toEqual([]);
        expect(await fx.audits("doc_access_request.withdrawn")).toBe(1);
        await accessRequests.ask(fx.state, carol, fx.page, ask(Level.Edit));
        const id = (await pending(fx))[0]!;
        await accessRequests.deny(fx.state, ada, id);
        expect(await accessRequests.withdraw(fx.state, carol, fx.page)).toBe(false);
        const status = (
          (await fx.state
            .db()
            .pool()
            .unsafe("SELECT status FROM omz.docs_access_requests WHERE id = $1", [id])) as unknown as {
            status: string;
          }[]
        )[0]!.status;
        expect(status).toBe("denied"); // a decided request stays
        expect((await call(app, ADA, "POST", `/api/v1/docs/access-requests/${id}/grant`, {}))[0]).toBe(409);
        expect(await fx.audits("doc_access_request.withdrawn")).toBe(1);
      }),
    TIMEOUT,
  );

  test(
    "watchers hear of new threads and edits once while unread",
    () =>
      withFixture(async (fx) => {
        const ada = await fx.caller(ADA);
        const app = router(fx.state);
        const watchPath = `/api/v1/docs/pages/${fx.page}/watch`;
        expect((await call(app, CAROL, "PUT", watchPath, null))[0]).toBe(404);
        const watching = await call(app, BOB, "PUT", watchPath, null);
        expect(watching[1]).toEqual({ watching: true });
        expect((await call(app, BOB, "PUT", watchPath, null))[1]).toEqual({ watching: true });
        const [root] = await thread(fx);
        expect((root.anchor as Any).start.item).toEqual({ client: 4, clock: 9 });
        const heard = await fx.inbox(BOB, "docs.comment");
        // a watcher hears about a new thread, not their own reply
        expect(heard.length).toBe(1);
        expect(heard[0]![0]).toBe("Ada commented on Plan");
        expect(await watch.pageEdited(fx.state, ada, fx.page)).toBe(1);
        // coalesced while unread
        expect(await watch.pageEdited(fx.state, ada, fx.page)).toBe(0);
        expect((await fx.inbox(BOB, "docs.watch"))[0]![0]).toBe("Ada edited Plan");
        await fx.state
          .db()
          .pool()
          .unsafe("UPDATE omz.notify_inbox SET read_at = now() WHERE person_id = $1", [BOB]);
        // told again once read
        expect(await watch.pageEdited(fx.state, ada, fx.page)).toBe(1);
      }),
    TIMEOUT,
  );

  test(
    "pages and spaces are watched and unwatched",
    () =>
      withFixture(async (fx) => {
        const app = router(fx.state);
        const watchPath = `/api/v1/docs/pages/${fx.page}/watch`;
        await call(app, BOB, "PUT", watchPath, null);
        expect(await fx.audits("doc_watch.added")).toBe(1);
        await call(app, BOB, "PUT", watchPath, null);
        expect(await fx.audits("doc_watch.added")).toBe(1); // a repeat writes nothing
        const off = await call(app, BOB, "DELETE", watchPath, null);
        expect(off[1]).toEqual({ watching: false });
        expect(await fx.audits("doc_watch.removed")).toBe(1);
        await call(app, BOB, "DELETE", watchPath, null);
        expect(await fx.audits("doc_watch.removed")).toBe(1);
        const space = await call(app, BOB, "PUT", "/api/v1/docs/spaces/ENG/watch", null);
        expect(space[1]).toEqual({ watching: true });
        expect(await watch.pageWatchers(fx.state, fx.page)).toEqual([BOB]);
        const unspace = await call(app, BOB, "DELETE", "/api/v1/docs/spaces/ENG/watch", null);
        expect(unspace[1]).toEqual({ watching: false });
        expect(await watch.pageWatchers(fx.state, fx.page)).toEqual([]);
        const hidden = await call(app, CAROL, "PUT", "/api/v1/docs/spaces/NOPE/watch", null);
        expect(hidden[0]).toBe(404);
      }),
    TIMEOUT,
  );

  test(
    "threads resolve reopen and list by state",
    () =>
      withFixture(async (fx) => {
        const [ada, bob] = [await fx.caller(ADA), await fx.caller(BOB)];
        const [root, reply] = await thread(fx);
        expect(reply.kind).toBe("inline");
        expect(reply.anchor ?? null).toBeNull();
        const noAnchor: NewComment = { ...pageComment("x"), kind: CommentKind.Inline };
        expect(await code(comments.create(fx.state, ada, fx.page, noAnchor))).toBe("bad_request");
        const app = router(fx.state);
        const resolvePath = `/api/v1/docs/comments/${reply.id}/resolve`;
        expect((await call(app, ADA, "POST", resolvePath, null))[0]).toBe(400);
        const resolved = await comments.resolve(fx.state, bob, root.id);
        expect(resolved.resolved?.by?.id ?? null).toBe(BOB);
        const first = resolved.resolved!.at;
        expect(await fx.audits("doc_comment.resolved")).toBe(1);
        const twice = await comments.resolve(fx.state, ada, root.id);
        expect(twice.resolved?.at ?? null).toBe(first); // a repeat keeps the first resolve
        expect(await fx.audits("doc_comment.resolved")).toBe(1);
        const query = new ListQuery();
        const open = CommentFilter.parse(null, "false");
        let listed = await commentReads.list(fx.state, bob, fx.page, query, open);
        expect(listed.items.length).toBe(0);
        listed = await commentReads.list(fx.state, bob, fx.page, query, DEFAULT_FILTER);
        expect(listed.items.length).toBe(1);
        const shown = listed.items[0]!;
        expect(shown.reply_count ?? null).toBe(1);
        expect(shown.replies?.map((c) => c.id) ?? null).toEqual([reply.id]);
        const reopened = await comments.reopen(fx.state, bob, root.id);
        expect(reopened.resolved ?? null).toBeNull();
        expect(await fx.audits("doc_comment.reopened")).toBe(1);
        await comments.reopen(fx.state, bob, root.id);
        expect(await fx.audits("doc_comment.reopened")).toBe(1);
        const openList = await commentReads.list(fx.state, bob, fx.page, query, open);
        expect(openList.items.length).toBe(1);
        const one = await commentReads.one(fx.state, bob, reply.id);
        expect(one.body_text).toBe("agreed");
        expect(await code(commentReads.one(fx.state, await fx.caller(CAROL), reply.id))).toBe("not_found");
      }),
    TIMEOUT,
  );

  test(
    "reactions count once per person and follow access",
    () =>
      withFixture(async (fx) => {
        const [ada, bob] = [await fx.caller(ADA), await fx.caller(BOB)];
        const [, reply] = await thread(fx);
        const react = (emoji: string): ReactionIn => ({
          target_kind: TargetKind.Comment,
          target_id: reply.id,
          emoji,
        });
        await reactions.change(fx.state, ada, react("👍"), Change.Add);
        const both = await reactions.change(fx.state, bob, react("👍"), Change.Add);
        const again = await reactions.change(fx.state, bob, react("👍"), Change.Add);
        expect(both).toEqual(again);
        expect(both.reactions.slice(0, 1).map((r) => [r.count, r.mine])).toEqual([[2, true]]);
        const gone = await reactions.change(fx.state, bob, react("👍"), Change.Remove);
        expect(gone.reactions.slice(0, 1).map((r) => [r.count, r.mine])).toEqual([[1, false]]);
        expect(await fx.audits("doc_reaction.added")).toBe(2); // a repeat writes nothing
        expect(await fx.audits("doc_reaction.removed")).toBe(1);
        expect(await code(reactions.change(fx.state, bob, react("a b"), Change.Add))).toBe("bad_request");
        const app = router(fx.state);
        const body = { target_kind: "page", target_id: fx.page, emoji: "🎉" };
        const onPage = await call(app, BOB, "PUT", "/api/v1/docs/reactions", body);
        expect(onPage[1].reactions[0].count).toBe(1);
        const pageReact: ReactionIn = { target_kind: TargetKind.Page, target_id: fx.page, emoji: "🎉" };
        const off = await reactions.change(fx.state, bob, pageReact, Change.Remove);
        expect(off.reactions).toEqual([]);
        const carol = await fx.caller(CAROL);
        expect(await code(reactions.change(fx.state, carol, pageReact, Change.Add))).toBe("not_found");
        const listed = await commentReads.list(fx.state, bob, fx.page, new ListQuery(), DEFAULT_FILTER);
        const replies = listed.items[0]?.replies;
        if (replies === undefined || replies === null) throw new Error("called unwrap on None");
        expect(replies.slice(0, 1).map((c) => c.reactions.length)).toEqual([1]);
      }),
    TIMEOUT,
  );

  test(
    "deletes leave tombstones until the thread is empty",
    () =>
      withFixture(async (fx) => {
        const bob = await fx.caller(BOB);
        const [root, reply] = await thread(fx);
        const app = router(fx.state);
        const path = `/api/v1/docs/comments/${root.id}`;
        expect((await call(app, BOB, "DELETE", path, null))[0]).toBe(403);
        expect((await call(app, ADA, "DELETE", path, null))[0]).toBe(204);
        const query = new ListQuery();
        const kept = await commentReads.list(fx.state, bob, fx.page, query, DEFAULT_FILTER);
        const tomb = kept.items[0]!;
        expect(tomb.deleted).toBe(true);
        expect([tomb.body_text, tomb.markdown]).toEqual(["", ""]);
        // replies keep their thread
        expect(tomb.replies?.length ?? null).toBe(1);
        await comments.delete(fx.state, bob, reply.id);
        expect(await fx.audits("doc_comment.deleted")).toBe(2);
        const empty = await commentReads.list(fx.state, bob, fx.page, query, DEFAULT_FILTER);
        expect(empty.items.length).toBe(0); // a dead thread leaves the list
        expect(await code(comments.delete(fx.state, bob, reply.id))).toBe("not_found");
        const listed = await call(app, CAROL, "GET", `/api/v1/docs/pages/${fx.page}/comments`, null);
        expect(listed[0]).toBe(404);
      }),
    TIMEOUT,
  );

  test(
    "thread lists page by cursor newest first",
    () =>
      withFixture(async (fx) => {
        const ada = await fx.caller(ADA);
        const ids: string[] = [];
        for (let n = 0; n < 3; n++) {
          const made = await comments.create(fx.state, ada, fx.page, pageComment(`note ${n}`));
          ids.push(made.id);
        }
        const app = router(fx.state);
        const path = `/api/v1/docs/pages/${fx.page}/comments?limit=2`;
        const first = await call(app, ADA, "GET", path, null);
        const got = (first[1].items as Any[]).map((c) => c.id);
        expect(got).toEqual([ids[2], ids[1]]);
        const cursor = first[1].next_cursor as string;
        expect(typeof cursor).toBe("string");
        const second = await call(app, ADA, "GET", `${path}&cursor=${cursor}`, null);
        expect(second[1].items[0].id).toEqual(ids[0]);
        expect(second[1].next_cursor).toBeNull();
        const taken: NewComment = { ...pageComment("dup"), id: ids[0]! };
        expect(await code(comments.create(fx.state, ada, fx.page, taken))).toBe("docs_id_taken");
      }),
    TIMEOUT,
  );

  test(
    "a new thread takes its kind from its anchor",
    () =>
      withFixture(async (fx) => {
        const ada = await fx.caller(ADA);
        const plain: NewComment = { ...pageComment("no kind"), kind: null };
        expect((await comments.create(fx.state, ada, fx.page, plain)).kind).toBe("page");
        const anchored: NewComment = {
          ...pageComment("no kind"),
          kind: null,
          anchor: { start: null, end: null, quote: "" },
        };
        expect((await comments.create(fx.state, ada, fx.page, anchored)).kind).toBe("inline");
        const stray: NewComment = {
          ...pageComment("x"),
          kind: CommentKind.Page,
          anchor: { start: null, end: null, quote: "" },
        };
        expect(await code(comments.create(fx.state, ada, fx.page, stray))).toBe("bad_request");
      }),
    TIMEOUT,
  );

  test(
    "every route answers through the router",
    () =>
      withFixture(async (fx) => {
        const app = router(fx.state);
        const page = fx.page;
        const created = await call(app, ADA, "POST", `/api/v1/docs/pages/${page}/comments`, {
          kind: "page",
          body: "via",
        });
        expect(created[0], JSON.stringify(created[1])).toBe(201);
        expect(created[1].body_text).toBe("via");
        const id = created[1].id as string;
        const patched = await call(app, ADA, "PATCH", `/api/v1/docs/comments/${id}`, { body: "changed" });
        expect(patched[1].body_text).toBe("changed");
        const resolved = await call(app, ADA, "POST", `/api/v1/docs/comments/${id}/resolve`, null);
        expect(resolved[1].resolved.by.name).toBe("Ada");
        const reopened = await call(app, ADA, "POST", `/api/v1/docs/comments/${id}/reopen`, null);
        expect(reopened[1].resolved).toBeNull();
        const asked = await call(app, CAROL, "POST", `/api/v1/docs/pages/${page}/access-requests`, {
          level: "view",
        });
        expect(asked).toEqual([202, { requested: true }]);
        const request = (await pending(fx))[0]!;
        const deny = await call(app, ADA, "POST", `/api/v1/docs/access-requests/${request}/deny`, null);
        expect(deny[1].status).toBe("denied");
        const missing = newId();
        const unknown = await call(app, ADA, "POST", `/api/v1/docs/access-requests/${missing}/deny`, null);
        expect(unknown[0]).toBe(404);
        const uri = `/api/v1/docs/reactions?target_kind=page&target_id=${page}&emoji=x`;
        expect((await call(app, ADA, "DELETE", uri, null))[1].reactions).toEqual([]);
      }),
    TIMEOUT,
  );
});

/** The actor of each test request, as Rust put it in the request's extensions. */
const ACTORS = new WeakMap<Request, Actor>();

function router(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.use("*", async (c, next) => {
    const actor = ACTORS.get(c.req.raw);
    if (actor !== undefined) c.set("actor", actor);
    await next();
  });
  app.onError(onError);
  app.route("/", routes(state));
  app.route("/", replacesV1(state));
  return app;
}

async function call(
  app: Hono<OmzEnv>,
  who: string,
  method: string,
  uri: string,
  body: Json,
): Promise<[number, Any]> {
  const request = new Request(`http://localhost${uri}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === null ? null : JSON.stringify(body),
  });
  ACTORS.set(request, user(who));
  const response = await app.request(request);
  const status = response.status;
  const text = await response.text();
  let value: Any = null;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  return [status, value];
}
