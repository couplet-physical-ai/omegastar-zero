// Comment routes for the in-memory Docs server (tests only), as API.md §8 has them: the paged list with
// kind/resolved filters and replies nested, post, edit, delete (tombstone), resolve/reopen and reactions.

import { ConnectError } from "../../../host/connect";
import { fakeId, type FakeDocsServer } from "../../../data/fake";
import { atLeast } from "../../../data/types";
import type * as T from "../../../data/types";

const now = () => new Date().toISOString();
const ID = "([0-9a-f-]{36})";
const notFound = () => new ConnectError({ status: 404, code: "not_found", message: "Not found", hint: "" });
const needs = (level: string) => new ConnectError({ status: 403, code: "docs_level_required", message: `This needs ${level} access`, hint: `Ask a page admin for ${level} access.` });
const bad = (message: string, hint = "") => new ConnectError({ status: 400, code: "bad_request", message, hint });

type Node = { type?: string; text?: string; attrs?: Record<string, unknown>; content?: Node[] };

/** The body's plain text (what the API calls body_text): one line per paragraph, mentions as @Label. */
export function plainText(n: unknown): string {
  const x = n as Node | null;
  if (!x || typeof x !== "object") return "";
  if (x.type === "text") return x.text ?? "";
  if (x.type === "mention") return `@${String(x.attrs?.label ?? "")}`;
  if (x.type === "hardBreak") return "\n";
  const kids = (x.content ?? []).map(plainText);
  return x.type === "doc" || x.type === "bulletList" || x.type === "orderedList" ? kids.join("\n") : kids.join("");
}

function levelOf(s: FakeDocsServer, pageId: string): T.Level {
  return s.stored(pageId).meta.my_level;
}

function needLevel(s: FakeDocsServer, pageId: string, want: "comment" | "admin") {
  if (!atLeast(levelOf(s, pageId), want)) throw needs(want);
}

function find(s: FakeDocsServer, id: string): T.Comment {
  const c = s.comments.find((x) => x.id === id);
  if (!c) throw notFound();
  s.stored(c.page_id);
  return c;
}

const byIdDesc = (a: T.Comment, b: T.Comment) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

function withReplies(s: FakeDocsServer, root: T.Comment): T.Comment {
  // oxlint-disable-next-line unicorn/no-array-sort -- sorts an array this code owns, as in the Folio source
  const replies = s.comments.filter((x) => x.thread_id === root.id && x.id !== root.id).sort((a, b) => -byIdDesc(a, b));
  return { ...root, replies: replies.slice(0, 100), reply_count: replies.length };
}

function list(s: FakeDocsServer, pageId: string, q: URLSearchParams): T.ListOut<T.Comment> {
  s.stored(pageId);
  const kind = q.get("kind");
  const resolved = q.get("resolved") ?? "all";
  const limit = Math.min(200, Math.max(1, Number(q.get("limit") ?? 50)));
  const cursor = q.get("cursor");
  const roots = s.comments
    .filter((c) => c.page_id === pageId && !c.parent_id && (!kind || c.kind === kind))
    .filter((c) => resolved === "all" || (resolved === "true") === !!c.resolved)
    .filter((c) => !cursor || c.id < cursor)
    // oxlint-disable-next-line unicorn/no-array-sort -- sorts an array this code owns, as in the Folio source
    .sort(byIdDesc);
  const page = roots.slice(0, limit);
  return { items: page.map((c) => withReplies(s, c)), next_cursor: roots.length > limit ? page.at(-1)!.id : null };
}

function emit(s: FakeDocsServer, c: T.Comment, op: string) {
  s.emit("comment", { page_id: c.page_id, comment_id: c.id, thread_id: c.thread_id, op });
}

function post(s: FakeDocsServer, pageId: string, b: Record<string, unknown>): T.Comment {
  needLevel(s, pageId, "comment");
  const parent = typeof b.parent_id === "string" ? s.comments.find((x) => x.id === b.parent_id && x.page_id === pageId) : undefined;
  if (b.parent_id && !parent) throw notFound();
  const root = parent ? (s.comments.find((x) => x.id === parent.thread_id) ?? parent) : undefined;
  const kind = root?.kind ?? (b.kind === "inline" ? "inline" : "page");
  if (!root && kind === "inline" && !b.anchor) throw bad("An inline comment needs an anchor", "Select the text to comment on first.");
  const text = b.body ? plainText(b.body) : String(b.markdown ?? "");
  if (!text.trim()) throw new ConnectError({ status: 400, code: "docs_invalid_content", message: "A comment needs some text", hint: "Write something before sending." });
  const id = typeof b.id === "string" ? b.id : fakeId();
  if (s.comments.some((x) => x.id === id)) throw new ConnectError({ status: 409, code: "conflict", message: "That comment already exists", hint: "" });
  const c: T.Comment = {
    id, page_id: pageId, thread_id: root?.id ?? id, parent_id: root?.id ?? null, kind, body: b.body ?? null, body_text: text,
    anchor: root ? null : ((b.anchor as T.Anchor | undefined) ?? null), resolved: null, author: s.me, agent: null,
    created_at: now(), edited_at: null, deleted: false, reactions: [],
  };
  s.comments.push(c);
  emit(s, c, "created");
  return c;
}

function patch(s: FakeDocsServer, id: string, b: Record<string, unknown>): T.Comment {
  const c = find(s, id);
  if (c.author?.id !== s.me.id || c.deleted) throw new ConnectError({ status: 403, code: "forbidden", message: "Only the author can edit a comment", hint: "" });
  c.body = b.body ?? c.body;
  c.body_text = b.body ? plainText(b.body) : String(b.markdown ?? c.body_text);
  c.edited_at = now();
  emit(s, c, "updated");
  return c;
}

function remove(s: FakeDocsServer, id: string) {
  const c = find(s, id);
  if (c.author?.id !== s.me.id) needLevel(s, c.page_id, "admin");
  Object.assign(c, { deleted: true, body: null, body_text: "", reactions: [] });
  emit(s, c, "deleted");
  return {};
}

function resolve(s: FakeDocsServer, id: string, on: boolean): T.Comment {
  const c = find(s, id);
  needLevel(s, c.page_id, "comment");
  if (c.parent_id) throw bad("Only a thread's first comment can be resolved");
  c.resolved = on ? { at: now(), by: s.me } : null;
  emit(s, c, on ? "resolved" : "reopened");
  return c;
}

/** Reactions are stored on the comment; `mine` is the signed-in person's. */
function react(s: FakeDocsServer, kind: unknown, target: unknown, emoji: unknown, on: boolean) {
  if (kind !== "comment" || typeof target !== "string" || typeof emoji !== "string" || !emoji) throw bad("Say which comment and which emoji");
  const c = find(s, target);
  needLevel(s, c.page_id, "comment");
  const hit = c.reactions.find((r) => r.emoji === emoji);
  if (on && !hit?.mine) c.reactions = hit ? c.reactions.map((r) => (r === hit ? { ...r, count: r.count + 1, mine: true } : r)) : [...c.reactions, { emoji, count: 1, mine: true }];
  if (!on && hit?.mine) c.reactions = c.reactions.flatMap((r) => (r !== hit ? [r] : r.count > 1 ? [{ ...r, count: r.count - 1, mine: false }] : []));
  emit(s, c, "reaction");
  return { target_kind: "comment", target_id: c.id, reactions: c.reactions };
}

export function installCommentRoutes(s: FakeDocsServer) {
  s.on("GET", new RegExp(`^/pages/${ID}/comments$`), (m, _b, q) => list(s, m[1]!, q));
  s.on("POST", new RegExp(`^/pages/${ID}/comments$`), (m, b) => post(s, m[1]!, b));
  s.on("PATCH", new RegExp(`^/comments/${ID}$`), (m, b) => patch(s, m[1]!, b));
  s.on("DELETE", new RegExp(`^/comments/${ID}$`), (m) => remove(s, m[1]!));
  s.on("POST", new RegExp(`^/comments/${ID}/(resolve|reopen)$`), (m) => resolve(s, m[1]!, m[2] === "resolve"));
  s.on("PUT", /^\/reactions$/, (_m, b) => react(s, b.target_kind, b.target_id, b.emoji, true));
  s.on("DELETE", /^\/reactions$/, (_m, _b, q) => react(s, q.get("target_kind"), q.get("target_id"), q.get("emoji"), false));
}

/** A comment written by someone else (or anyone), straight into the store: fixtures for tests and harnesses. */
export function seedComment(s: FakeDocsServer, pageId: string, c: Partial<T.Comment> & { text: string }): T.Comment {
  const id = c.id ?? fakeId();
  const { text, ...rest } = c;
  const body = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] };
  const row: T.Comment = {
    id, page_id: pageId, thread_id: c.parent_id ? (s.comments.find((x) => x.id === c.parent_id)?.thread_id ?? c.parent_id) : id, parent_id: null, kind: "page",
    body, body_text: text, anchor: null, resolved: null, author: s.me, agent: null, created_at: now(), edited_at: null, deleted: false, reactions: [], ...rest,
  };
  s.comments.push(row);
  return row;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
