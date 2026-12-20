/**
 * The docs operations on comments, reactions, labels, backlinks, attachments, exports, search, access requests,
 * watching, events, health and link previews.
 */
import { z } from "zod";

import { u32 } from "../../../core/index.ts";
import {
  Attachment,
  Attachments,
  DocsAccessAsked,
  DocsAccessRequest,
  DocsAccessRequestPage,
  DocsCommentPage,
  DocsLinkPreview,
  DocsReactions,
  DocsThreadComment,
  DocsUnfurlBatch,
  DocsUnfurlSigned,
  DocsWatchOut,
  Health,
  LabelCounts,
  LabelsOut,
  PageRefs,
  Quick,
  SearchResults,
  Wire,
} from "./answers.ts";
import { AttachmentId, Id, LabelName, PageFile, PageId, PageLabel } from "./params.ts";
import { registry } from "./registry.ts";
import {
  ContentQuery,
  DocsAccessGrantIn,
  DocsAccessRequestIn,
  DocsCommentPatch,
  DocsNewComment,
  DocsReactionIn,
  DocsUnfurlUrls,
  ExportQuery,
  ImageQuery,
  LabelIn,
  LabelsIn,
  LabelsQuery,
  Paged,
  QuickQuery,
  SearchQuery,
  UnfurlQuery,
  UploadForm,
} from "./requests.ts";

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/access-requests",
  tags: ["docs"],
  summary: "List access requests you can decide",
  description: "List access requests on pages you administer, newest first: pending ones by default, status=all for decided ones too, page_id for one page. Each names the page, its space, the requester, the level, the message and the status. Paged by limit and cursor. Writes nothing.",
  operationId: "docs.access_requests_list",
  responses: {
    "200": { content: { "application/json": { schema: DocsAccessRequestPage } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/docs/access-requests/{id}/deny",
  tags: ["docs"],
  summary: "Deny an access request",
  description: "Deny a pending request on a page you administer; nothing is granted and nobody is notified. A decided request is 409 docs_request_decided.",
  operationId: "docs.access_request_deny",
  request: {
    params: Id,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsAccessRequest } } },
    "403": { description: "Not a page admin" },
    "404": { description: "No such request you can see" },
    "409": { description: "Decided" },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/docs/access-requests/{id}/grant",
  tags: ["docs"],
  summary: "Grant an access request",
  description: "Grant a pending request on a page you administer: the requester's person key goes into the page's access list (the space's list when the page inherits it) at the requested level, or at level when you send one (view, comment or edit). The requester is notified. A decided request is 409 docs_request_decided; a requester who left or a page that moved space is 409 docs_request_stale.",
  operationId: "docs.access_request_grant",
  request: {
    params: Id,
    body: {
      content: {
        "application/json": { schema: DocsAccessGrantIn },
      },
      required: true,
    },
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsAccessRequest } } },
    "403": { description: "Not a page admin" },
    "404": { description: "No such request you can see" },
    "409": { description: "Decided or stale" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/admin/health",
  tags: ["docs"],
  summary: "Read the Docs health counters (docs admins)",
  description: "Integers only, counted since this server started: unaudited_writes, pending_completions, derive_failing_pages, pool_timeouts, event_streams and process_started_at (Unix seconds). Needs docs:admin (or admin). Writes nothing. Errors: 403 docs_admin_required.",
  operationId: "docs.health",
  responses: {
    "200": { content: { "application/json": { schema: Health } } },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/docs/attachments/{id}",
  tags: ["docs"],
  summary: "Delete an attachment from its page",
  description: "Removes the attachment from its page (needs edit on the page); its bytes stay while any other record uses them, and an upload of the same bytes brings the attachment back. Writes an audit row. Errors: 403 without docs:write or edit, 404 for an unknown or deleted attachment or a page you cannot view, 409 in an archived space.",
  operationId: "docs.attachment_delete",
  request: {
    params: AttachmentId,
  },
  responses: {
    "204": { description: "Deleted" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/attachments/{id}/content",
  tags: ["docs"],
  summary: "Download an attachment's bytes",
  description: "The attachment's bytes with its stored type. View on its page is checked on every request, and an attachment of a page you cannot view answers 404 like an unknown one. Raster images are served inline, everything else (or download=true) as an attachment; always X-Content-Type-Options nosniff and a sandboxing Content-Security-Policy. ETag is the content hash (304 on If-None-Match). The v0.1 path /api/v1/docs/attachments/{id} answers the same way, so old image links keep working. Writes nothing. Errors: 403 without docs:read, 404.",
  operationId: "docs.attachment_get",
  request: {
    params: AttachmentId,
    query: ContentQuery,
  },
  responses: {
    "200": { description: "The bytes", content: { "application/octet-stream": { schema: z.array(u32()) } } },
    "304": { description: "Not modified" },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/docs/comments/{id}",
  tags: ["docs"],
  summary: "Delete a comment, keeping its replies threaded",
  description: "Delete a comment you wrote, or any comment on a page you administer. It becomes a tombstone: its body goes, and a thread root with live replies stays listed, empty, so the replies keep their thread. Deleting again is 404. Reactions on it stay stored but are no longer shown.",
  operationId: "docs.comment_delete",
  request: {
    params: Id,
  },
  responses: {
    "204": {},
    "403": { description: "Not yours and not a page admin" },
    "404": { description: "No such comment you can view" },
  },
});

registry.registerPath({
  method: "patch",
  path: "/api/v1/docs/comments/{id}",
  tags: ["docs"],
  summary: "Edit your own comment",
  description: "Replace the body of a comment you wrote (Markdown with @[Name](person:<uuid>) mentions, or a ProseMirror doc in the comment subset). Only people the new body mentions for the first time are notified; a mention that stays is never sent again. Someone else's comment is 403 docs_comment_author_only; a deleted one is 404.",
  operationId: "docs.comment_update",
  request: {
    params: Id,
    body: {
      content: {
        "application/json": { schema: DocsCommentPatch },
      },
      required: true,
    },
  },
  responses: {
    "200": { content: { "application/json": { schema: z.lazy(() => DocsThreadComment) } } },
    "403": { description: "Not yours" },
    "404": { description: "No such comment you can view" },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/docs/comments/{id}/reopen",
  tags: ["docs"],
  summary: "Reopen a resolved comment thread",
  description: "Reopen a resolved thread (send the root comment's id; a reply's id is 400). Needs comment access to the page. Reopening an open thread changes nothing. The thread shows again under resolved=false.",
  operationId: "docs.comment_reopen",
  request: {
    params: Id,
  },
  responses: {
    "200": { content: { "application/json": { schema: z.lazy(() => DocsThreadComment) } } },
    "400": { description: "Not a thread root" },
    "404": { description: "No such comment you can view" },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/docs/comments/{id}/resolve",
  tags: ["docs"],
  summary: "Resolve a comment thread",
  description: "Mark a thread resolved (send the root comment's id; a reply's id is 400). Needs comment access to the page. Resolving a resolved thread changes nothing and keeps who resolved it first. Lists filter by resolved=false|true|all; comment_reopen undoes it.",
  operationId: "docs.comment_resolve",
  request: {
    params: Id,
  },
  responses: {
    "200": { content: { "application/json": { schema: z.lazy(() => DocsThreadComment) } } },
    "400": { description: "Not a thread root" },
    "404": { description: "No such comment you can view" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/events",
  tags: ["docs"],
  summary: "Stream Docs changes you can see as server-sent events",
  description: "Server-sent events: `ready` ({}) first, then `docs` frames carrying ids only (tree, page, comment, space and your notification changes), each sent only if you can see its page and space at that moment; `access` frames ({page_id, space_id, my_level}, null = lost) when your level on a page or space you were told about changes; `resync` ({}) when your stream fell behind and you should re-read; `keepalive` comments every 15 s. Every 300 s the stream re-checks your credential and ends when it no longer holds. Writes nothing. Errors: 403 without docs:read, 429 docs_too_many_streams past 5 streams per person.",
  operationId: "docs.events",
  responses: {
    "200": { content: { "text/event-stream": { schema: Wire } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/labels",
  tags: ["docs"],
  summary: "List labels on pages you can view, with how many such pages carry each",
  description: "Labels in name order, each with the number of pages you can view that carry it (counted up to 100; count_capped says there are more). A label used only on pages hidden from you is not listed. q filters by name prefix. Paged by name: limit 1 to 200 (default 50), next_cursor for the next page. Writes nothing. Errors: 400 for a bad cursor, 403 without docs:read.",
  operationId: "docs.labels_list",
  request: {
    query: LabelsQuery,
  },
  responses: {
    "200": { content: { "application/json": { schema: LabelCounts } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/labels/{name}/pages",
  tags: ["docs"],
  summary: "List the pages you can view that carry a label, newest first",
  description: "Pages carrying the label (matched trimmed and lower-cased) that you can view, newest page first; each item is a page summary (id, title, icon, space_key, parent_id, status, edited_at). Trashed pages and pages in deleted spaces are left out. Paged: limit 1 to 200 (default 50), next_cursor for the next page. Writes nothing. Errors: 400 for a bad cursor, 403 without docs:read.",
  operationId: "docs.label_pages",
  request: {
    params: LabelName,
    query: Paged,
  },
  responses: {
    "200": { content: { "application/json": { schema: PageRefs } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/docs/pages/{id}/access-requests",
  tags: ["docs"],
  summary: "Ask for access to a page",
  description: "Ask a page's admins for view, comment or edit access, with an optional message (at most 1000 characters). The page's admins are notified. Asking again while a request is pending updates it; asking for a level you already hold does nothing. The answer is {requested: true} whether or not the page exists or you can see it, so asking reveals nothing.",
  operationId: "docs.access_request_create",
  request: {
    params: Id,
    body: {
      content: {
        "application/json": { schema: DocsAccessRequestIn },
      },
      required: true,
    },
  },
  responses: {
    "202": { content: { "application/json": { schema: DocsAccessAsked } } },
    "400": { description: "Bad level or message" },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/docs/pages/{id}/access-requests",
  tags: ["docs"],
  summary: "Withdraw your pending access request on a page",
  description: "Take back the access request you have pending on a page, before its admins decide it. Only your own request, and only while it is pending: a granted or denied one stays as it was. The answer is 204 whether or not you had one, so withdrawing reveals nothing about the page.",
  operationId: "docs.access_request_withdraw",
  request: {
    params: Id,
  },
  responses: {
    "204": { description: "Nothing of yours is pending on the page now" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/pages/{id}/attachments",
  tags: ["docs"],
  summary: "List a page's attachments, newest first",
  description: "The page's live attachments, newest first: id, blob_id, filename, mime, size, sha256, width and height for images, created_by, via_agent, created_at and url (the download path). Needs view on the page. Paged: limit 1 to 200 (default 50), next_cursor for the next page. Writes nothing. Errors: 400 for a bad cursor, 403 without docs:read, 404 for a page you cannot view.",
  operationId: "docs.attachments_list",
  request: {
    params: PageId,
    query: Paged,
  },
  responses: {
    "200": { content: { "application/json": { schema: Attachments } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/docs/pages/{id}/attachments",
  tags: ["docs"],
  summary: "Upload a file to a page (up to 64 MiB)",
  description: "Stores the multipart `file` part (at most 64 MiB) and attaches it to the page; needs edit on the page. Image bytes get their sniffed type and pixel size whatever was declared; other files keep their declared type unless a browser could render or run it (HTML, XML, SVG, script), which is stored as application/octet-stream. The filename is cut to its last path segment. The same bytes already on the page answer 200 with that attachment (restored if it was deleted); new ones answer 201. Writes an audit row. Errors: 400 docs_upload_invalid, 403 without docs:write or edit, 404 for a page you cannot view, 409 in an archived space, 413 docs_upload_too_large.",
  operationId: "docs.attachment_upload",
  request: {
    params: PageId,
    body: {
      content: {
        "multipart/form-data": { schema: UploadForm },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "Already attached", content: { "application/json": { schema: Attachment } } },
    "201": { content: { "application/json": { schema: Attachment } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/pages/{id}/backlinks",
  tags: ["docs"],
  summary: "List the pages you can view that link to or include a page",
  description: "Pages whose current content links to the page (a page link or an include), newest linking page first, each once; a page's links to itself are left out, and so are linking pages you cannot view, trashed pages and pages of deleted spaces. Items are page summaries (id, title, icon, space_key, parent_id, status, edited_at). Paged: limit 1 to 200 (default 50), next_cursor for the next page. Writes nothing (a server admin's read of a page no grant of theirs reaches is audited). Errors: 400 for a bad cursor, 403 without docs:read, 404 for a page you cannot view.",
  operationId: "docs.page_backlinks",
  request: {
    params: PageId,
    query: Paged,
  },
  responses: {
    "200": { content: { "application/json": { schema: PageRefs } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/pages/{id}/comments",
  tags: ["docs"],
  summary: "List a page's comment threads with their replies",
  description: "List the comment threads of a page you can view, newest first, each with its replies (oldest first, at most 100) and reaction counts. kind filters page or inline threads; resolved is false, true or all (default all). A deleted root stays listed, empty, while a reply lives. Bodies come as ProseMirror JSON, plain text and Markdown with @[Name](person:<uuid>) mentions. Paged by limit and cursor. Writes nothing.",
  operationId: "docs.comments_list",
  request: {
    params: Id,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsCommentPage } } },
    "404": { description: "No such page you can view" },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/docs/pages/{id}/comments",
  tags: ["docs"],
  summary: "Comment on a page, start an inline thread or reply",
  description: "Add a comment to a page you may comment on. body is Markdown (mention people as @[Name](person:<uuid>), ids from principals_list or People) or a ProseMirror doc limited to paragraphs, lists, quotes, code and simple marks. A new thread is kind page, or inline with anchor {start, end, quote, blockId?, offset?}; kind defaults from whether an anchor is sent. parent_id replies in that comment's thread. Mentioned people who can view the page, the thread's earlier participants and the page's watchers are notified once; never you.",
  operationId: "docs.comment_create",
  request: {
    params: Id,
    body: {
      content: {
        "application/json": { schema: DocsNewComment },
      },
      required: true,
    },
  },
  responses: {
    "201": { content: { "application/json": { schema: z.lazy(() => DocsThreadComment) } } },
    "403": { description: "Needs comment access" },
    "409": { description: "docs_id_taken" },
    "422": { description: "Bad body or anchor" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/pages/{id}/export",
  tags: ["docs"],
  summary: "Export a page, or its subtree as a zip",
  description: "Downloads the page as a file: markdown (default; a # title line, no block ids), html (a standalone page) or print (standalone HTML with print rules, for printing to PDF). format=zip, or children=true with any format, gives the page and every descendant you can view as a .zip with one <slug>-<id>/index.<ext> per page nested like the tree; a hidden page's subtree is left out. Page links show titles only for pages you can view. Needs view on the page. The x-docs-export-cut header is true when a page was over the read limit (its file ends with a marker). Writes nothing. Errors: 400 for an unknown format, 403 without docs:read, 404 for a page you cannot view, 413 docs_too_large past 500 pages or 64 MiB.",
  operationId: "docs.page_export",
  request: {
    params: PageId,
    query: ExportQuery,
  },
  responses: {
    "200": { description: "The file, as an attachment", content: { "application/octet-stream": { schema: z.array(u32()) } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/pages/{id}/files/{blob_id}",
  tags: ["docs"],
  summary: "Download a file attached to a page by its file id",
  description: "The bytes of the page's live attachment with file id blob_id, as page content refers to images (files/{blob_id}). View on the page is checked on every request; an unknown file, or one not attached to this page, answers 404. Headers as for docs.attachment_get. Writes nothing. Errors: 403 without docs:read, 404.",
  operationId: "docs.file_get",
  request: {
    params: PageFile,
    query: ContentQuery,
  },
  responses: {
    "200": { description: "The bytes", content: { "application/octet-stream": { schema: z.array(u32()) } } },
    "304": { description: "Not modified" },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/docs/pages/{id}/labels",
  tags: ["docs"],
  summary: "Replace a page's labels",
  description: "Sets the page's labels to exactly the list sent (needs edit on the page). Labels are trimmed and lower-cased, 1 to 64 characters with no whitespace, comma or control character; duplicates collapse; at most 100 per page. Returns the page's labels, sorted. A change writes an audit row. Errors: 400 docs_label_invalid, 403 without docs:write or edit, 404 for a page you cannot view, 409 for an archived page.",
  operationId: "docs.page_labels_set",
  "x-omz-destructive": true,
  request: {
    params: PageId,
    body: {
      content: {
        "application/json": { schema: LabelsIn },
      },
      required: true,
    },
  },
  responses: {
    "200": { content: { "application/json": { schema: LabelsOut } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/docs/pages/{id}/labels",
  tags: ["docs"],
  summary: "Add one label to a page",
  description: "Adds one label to the page (needs edit on the page); adding a label the page already has changes nothing. The name is trimmed and lower-cased, 1 to 64 characters with no whitespace, comma or control character, and a page carries at most 100. Returns the page's labels, sorted. Errors: 400 docs_label_invalid, 403 without docs:write or edit, 404 for a page you cannot view, 409 for an archived page.",
  operationId: "docs.page_labels_add",
  request: {
    params: PageId,
    body: {
      content: {
        "application/json": { schema: LabelIn },
      },
      required: true,
    },
  },
  responses: {
    "200": { content: { "application/json": { schema: LabelsOut } } },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/docs/pages/{id}/labels/{name}",
  tags: ["docs"],
  summary: "Remove one label from a page",
  description: "Removes one label from the page (needs edit on the page); removing a label the page does not carry changes nothing. The name is matched trimmed and lower-cased. Returns the page's labels, sorted. Errors: 400 docs_label_invalid, 403 without docs:write or edit, 404 for a page you cannot view, 409 for an archived page.",
  operationId: "docs.page_label_remove",
  request: {
    params: PageLabel,
  },
  responses: {
    "200": { content: { "application/json": { schema: LabelsOut } } },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/docs/pages/{id}/watch",
  tags: ["docs"],
  summary: "Watch a page",
  description: "Start watching a page you can view: you are notified of new comment threads on it and of edits by others (one unread notification per page until you read it). Watching again changes nothing. Returns {watching: true}.",
  operationId: "docs.page_watch",
  request: {
    params: Id,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsWatchOut } } },
    "404": { description: "No such page you can view" },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/docs/pages/{id}/watch",
  tags: ["docs"],
  summary: "Stop watching a page",
  description: "Stop watching a page you can view. Watching its space still tells you about it. Returns {watching: false}; unwatching a page you do not watch changes nothing.",
  operationId: "docs.page_unwatch",
  request: {
    params: Id,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsWatchOut } } },
    "404": { description: "No such page you can view" },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/docs/reactions",
  tags: ["docs"],
  summary: "React to a page or comment with an emoji",
  description: "Add your emoji reaction to a page or a comment (target_kind page or comment, target_id, emoji of 1-64 characters without spaces). Needs comment access to the page. Adding one you already have changes nothing. Returns every reaction on the target with counts and whether each is yours. A hidden or deleted target is 404.",
  operationId: "docs.reaction_add",
  request: {
    body: {
      content: {
        "application/json": { schema: DocsReactionIn },
      },
      required: true,
    },
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsReactions } } },
    "400": { description: "Bad emoji" },
    "403": { description: "Needs comment access" },
    "404": { description: "No such target" },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/docs/reactions",
  tags: ["docs"],
  summary: "Take back your emoji reaction",
  description: "Remove your emoji reaction from a page or a comment, named by the query (target_kind, target_id, emoji). Needs comment access to the page. Removing one you do not have changes nothing. Returns the target's remaining reactions.",
  operationId: "docs.reaction_remove",
  responses: {
    "200": { content: { "application/json": { schema: DocsReactions } } },
    "404": { description: "No such target" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/search",
  tags: ["docs"],
  summary: "Search the pages you can view by words, with typo matching on titles",
  description: "Full-text search over every page you can view (title weighted above body, simple and english stemming). q uses websearch syntax: \"exact phrase\", -not, or. When no visible page matches the words, a plain query of 3+ characters falls back to title typo matching (pg_trgm trigrams; a plain title match when the database has no pg_trgm; the response's fuzzy says which). Filters: space (key, repeat), label (repeat: any of them), author (person id or email), updated_after, in=all|title|body. When the database has pgvector and the docs.embeddings setting names an embeddings endpoint, in=all matches are also ranked by similar meaning (semantic=false turns it off; the response's semantic says whether it ran). Returns items (page summary with space_key and space_name, author, score, title_highlights and snippet.highlights as [start, end) character ranges, matched title|body), next_cursor and partial (more than 5000 word matches or 500 typo matches: only those were ranked). Hidden pages never match and never count. Writes nothing. Errors: 400 for a blank or over-long q or a bad cursor; 503 docs_search_busy when a statement passes its 2 s budget (retry, or narrow with space or label). For a page picker use docs.quick_find.",
  operationId: "docs.search",
  request: {
    query: SearchQuery,
  },
  responses: {
    "200": { content: { "application/json": { schema: SearchResults } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/search/quick",
  tags: ["docs"],
  summary: "Find pages you can view by part of their title",
  description: "Title-only find for pickers and the command palette: prefix matches first, then titles containing q, then (with pg_trgm) titles within a typo of it, then the latest edited. Blank q lists the latest edited pages. space limits it to one space key; limit is 1 to 20 (default 10). Returns items (id, title, icon, space_key, space_name, parent_title (null when the parent is hidden from you), edited_at); this list has no cursor. Hidden pages never match. Writes nothing. For full text, filters and paging use docs.search.",
  operationId: "docs.quick_find",
  request: {
    query: QuickQuery,
  },
  responses: {
    "200": { content: { "application/json": { schema: Quick } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/unfurl",
  tags: ["docs"],
  summary: "Preview a link as a card",
  description: "Answers a link card for `url`, or null when the link should render plain. Links into this server (`/app/docs/{space}/{page}`, `/docs/{space}/{page}`, `/d/{page}`, relative or on this server's domain) are answered for you from the database: a page you cannot open comes back restricted with no title. Other links are fetched under the SSRF policy (http/https on 80/443, public addresses only, at most 3 redirects, 5 s, head only) and cached for every caller (24 h, failures 1 h); sign-in walls and challenge or error pages answer null. image and favicon_url are signed proxy paths. At most 60 uncached fetches per person per minute (past it: null). Writes nothing. Errors: 403 without docs:read.",
  operationId: "docs.unfurl",
  request: {
    query: UnfurlQuery,
  },
  responses: {
    "200": { description: "the preview, or null", content: { "application/json": { schema: z.union([
          DocsLinkPreview,
          z.null(),
        ]) } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/docs/unfurl/batch",
  tags: ["docs"],
  summary: "Preview many links at once",
  description: "Answers docs.unfurl's card for every URL in urls (at most 100 entries, 20 distinct), keyed by each URL exactly as sent; null means render a plain link. Internal links are answered for you from the database; public pages are fetched at most 6 at a time, from the shared cache when warm, all within about 5.5 s (a slower page answers null now and is cached for the next call). Writes nothing. Errors: 400 over the caps, 403 without docs:read.",
  operationId: "docs.unfurl_batch",
  "x-omz-read-only": true,
  request: {
    body: {
      content: {
        "application/json": { schema: DocsUnfurlUrls },
      },
      required: true,
    },
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsUnfurlBatch } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/unfurl/image",
  tags: ["docs"],
  summary: "Load a signed preview image",
  description: "Answers the image behind a path this server signed (a card's image or favicon_url, or docs.unfurl_sign): PNG, JPEG, GIF, WebP, AVIF or ICO only, sniffed from the bytes (never SVG), at most 5 MiB, fetched under the SSRF policy within 5 s and cached (24 h; failures 1 h). The reply is inert: the sniffed type, nosniff, a deny-all CSP and same-origin only. Errors: 403 without docs:read; 404 for a bad signature, a refused or failed fetch and anything not an image; 429 docs_rate_limited past 300 uncached images per person per minute.",
  operationId: "docs.unfurl_image",
  request: {
    query: ImageQuery,
  },
  responses: {
    "200": { description: "PNG, JPEG, GIF, WebP, AVIF or ICO bytes" },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/docs/unfurl/sign",
  tags: ["docs"],
  summary: "Sign image links for the proxy",
  description: "Answers, for each external image URL in urls (at most 100), the same-origin proxy path a browser may load (`/api/v1/docs/unfurl/image?u=…&sig=…`), keyed by each URL exactly as sent; null means the SSRF policy refuses it (not http/https on 80/443, an address literal, localhost or this server's own domain). Fetches nothing and writes nothing. Errors: 400 over 100 urls, 403 without docs:read.",
  operationId: "docs.unfurl_sign",
  "x-omz-read-only": true,
  request: {
    body: {
      content: {
        "application/json": { schema: DocsUnfurlUrls },
      },
      required: true,
    },
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsUnfurlSigned } } },
  },
});
