/** The docs operations on pages: reads, writes, moves, copies, access, content and versions. */
import {
  ContentOut,
  Diff,
  DocsAncestors,
  DocsDescendants,
  DocsPage,
  DocsPageAccess,
  DocsPageSummaries,
  DocsPageSummary,
  DocsPlaced,
  DocsStarred,
  DocsTrashed,
  DocsWidens,
  OpsWrote,
  Restored,
  StateOut,
  Version,
  VersionDoc,
  Versions,
} from "./answers.ts";
import { Id, PageId, PageVersion } from "./params.ts";
import { registry } from "./registry.ts";
import {
  ChildrenParams,
  ContentIn,
  DepthParams,
  DiffQuery,
  DocsCopyIn,
  DocsMoveIn,
  DocsNewPage,
  DocsPageAccessIn,
  DocsPagePatch,
  DocsRestoreIn,
  NamedIn,
  OpsIn,
  PageQueryParams,
  StateQuery,
  VersionQuery,
  VersionsQuery,
} from "./requests.ts";

registry.registerPath({
  method: "post",
  path: "/api/v1/docs/pages",
  tags: ["docs"],
  summary: "Create a page from Markdown, HTML, JSON or a template",
  description: "Create a page in space_key: under parent_id (null = the top level), placed after_id or before_id among the siblings you can view there (default last), with title, icon, width (narrow, wide, full) and content in format markdown (a string), html (a string) or json (ProseMirror JSON as the document schema defines it). template_id starts it from a template instead (content is then ignored). Needs edit on the parent, or on the space for a top-level page. The page inherits the parent's access. id may be a client-minted UUIDv7. Errors: 400 docs_invalid_content, 409 docs_id_taken, 409 docs_id_retired (a page deleted forever had that id), 422 docs_tree_too_deep, 503 docs_tree_busy (retry). Was POST /spaces/{key}/pages in v0.1.",
  operationId: "docs.page_create",
  request: {
    body: {
      content: {
        "application/json": { schema: DocsNewPage },
      },
      required: true,
    },
  },
  responses: {
    "201": { content: { "application/json": { schema: DocsPage } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/pages/{id}",
  tags: ["docs"],
  summary: "Get a page with its content as JSON, Markdown, HTML or text",
  description: "Get page id: its summary, space, ancestors (root first, hidden ones skipped), width, verified, owner, created_by, content_rev (send it as base_rev to docs.page_content_put), outline, my_level, starred, watching and content in format json (default, ProseMirror JSON), markdown, html, text or none. block limits content to one block (a heading: its whole section). Records a visit for docs.recent_list unless visit=false. 404 not_found when the page is unknown, hidden from you or in the trash.",
  operationId: "docs.page_get",
  parameters: PageQueryParams,
  request: {
    params: Id,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsPage } } },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/docs/pages/{id}",
  tags: ["docs"],
  summary: "Move a page and its subtree to the trash",
  description: "Move page id and every live page under it to the trash as one group (edit on the page). They disappear from the tree, search and lists, and come back together with docs.trash_restore; docs.trash_purge deletes them forever. trashed counts the group's pages you can view. 404 not_found when the page is unknown, hidden or already in the trash; 503 docs_tree_busy (retry).",
  operationId: "docs.page_trash",
  request: {
    params: Id,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsTrashed } } },
  },
});

registry.registerPath({
  method: "patch",
  path: "/api/v1/docs/pages/{id}",
  tags: ["docs"],
  summary: "Change a page's title, icon, width, status, verification or owner",
  description: "Change the metadata of page id (edit; owner_id needs admin): title (up to 500 characters), icon (empty string clears), width (narrow, wide, full), status (current, archived), verified (true marks it verified by you now, false clears) and owner_id (an active person). Absent fields stay. Content is saved with docs.page_content_put or docs.page_ops, not here: in v0.1 docs.page_update was a PUT of content, now it is this PATCH, and a raw PUT on this path answers 405. Answers the page without content (format none).",
  operationId: "docs.page_update",
  request: {
    params: Id,
    body: {
      content: {
        "application/json": { schema: DocsPagePatch },
      },
      required: true,
    },
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsPage } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/pages/{id}/access",
  tags: ["docs"],
  summary: "Read who can open a page",
  description: "Read who can open page id: restricted (true when it has its own list), inherits_from (the space, or the restricted page whose list applies, null when that page is hidden from you), grants (the list in effect, each a principal key with a level view < comment < edit < admin), space_admins (they always have admin), my_level and can_manage. Needs view; a page you cannot view is 404 not_found. Answers etag in the body and the ETag header; send it back when you change the page's access.",
  operationId: "docs.page_access_get",
  request: {
    params: Id,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsPageAccess } } },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/docs/pages/{id}/access",
  tags: ["docs"],
  summary: "Restrict a page or make it inherit again",
  description: "Set who can open page id (page admins): restricted true gives it its own grants (the whole list, replacing what it inherited; its unrestricted descendants follow), restricted false makes it inherit from its parent or the space again. Send if_match set to the etag you read (or an If-Match header; a stale one is 409 docs_access_stale). You must keep admin: through a grant that covers you, as a space admin or as a server admin (409 docs_acl_lockout otherwise). A personal space names only its owner (409 docs_personal_space_private). People the change adds by person key hear that the page was shared with them. Sockets that lost access close at once.",
  operationId: "docs.page_access_update",
  "x-omz-destructive": true,
  request: {
    params: Id,
    body: {
      content: {
        "application/json": { schema: DocsPageAccessIn },
      },
      required: true,
    },
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsPageAccess } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/pages/{id}/ancestors",
  tags: ["docs"],
  summary: "List a page's ancestors, root first",
  description: "List the ancestors of page id from the top of its space down to its parent (the breadcrumb), as items of {id, title, icon, space_key}. Ancestors you cannot view are skipped, never named. 404 not_found when the page is unknown, hidden from you or in the trash; 422 docs_tree_too_deep when the tree is broken.",
  operationId: "docs.page_ancestors",
  request: {
    params: Id,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsAncestors } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/pages/{id}/children",
  tags: ["docs"],
  summary: "List a page's children in sibling order",
  description: "List the children of page id that you can view, in sibling order (the order of the page tree), each a page summary with a 200-character excerpt, child_count and restricted. Paged: pass limit (1-200) and the next_cursor of the previous answer as cursor. Children you cannot view are left out. 404 not_found when the page is unknown, hidden from you or in the trash.",
  operationId: "docs.page_children",
  parameters: ChildrenParams,
  request: {
    params: Id,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsPageSummaries } } },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/docs/pages/{id}/content",
  tags: ["docs"],
  summary: "Replace a page's whole content (JSON, Markdown or HTML)",
  description: "Replaces the page's content with content in format json (ProseMirror JSON, default), markdown or html (a string). Send base_rev, the content_rev you read: 409 docs_stale_rev when the page moved since (re-read and retry). A page that already has content needs base_rev or overwrite: true (a deliberate blind replace), else 400 docs_base_rev_required; a blank page takes neither. Markdown and HTML land onto the current blocks, so blocks you did not change keep their ids, comments and history. The head is saved as a version first (labelled version_label when given). Open editors see the write at once; derived content refreshes before the answer. For a local change on a page people are editing, send block ops instead. Answers content_rev, version, changed_blocks and stored: 200 once stored, 202 with stored false when applied but not stored yet (do not resend). Nothing changed writes nothing. Body up to 8 MiB. Needs edit on the page; writes audit rows. Errors: 400 docs_invalid_content, 400 docs_base_rev_required, 403 without docs:write or edit, 404 for a page you cannot view, 409 docs_stale_rev, 413 docs_too_large, 422 docs_table_too_large, 503 db_busy (retry).",
  operationId: "docs.page_content_put",
  "x-omz-destructive": true,
  request: {
    params: PageId,
    body: {
      content: {
        "application/json": { schema: ContentIn },
      },
      required: true,
    },
  },
  responses: {
    "200": { content: { "application/json": { schema: ContentOut } } },
    "202": { content: { "application/json": { schema: ContentOut } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/docs/pages/{id}/copy",
  tags: ["docs"],
  summary: "Copy a page, optionally with its subtree",
  description: "Copy page id (view on it; edit on the destination) to space_key (default its own space) under parent_id (null = the top level; absent with no space_key = right after the source), placed after_id or before_id. title defaults to \"Copy of <title>\". include_children copies the pages under it that you can view (at most 500 pages, else 413 docs_too_large); include_attachments and include_labels default true. Copies get new ids and inherit the destination's access. When that would let more people read a copied page than the page itself, the copy is refused with 409 docs_copy_widens: send widen: true (admin on the source and every widening page) to copy anyway. dry_run: true runs every check except widen and answers 200 {\"widens\": bool} without writing. Answers 201 with the new root's summary; 503 docs_tree_busy (retry).",
  operationId: "docs.page_copy",
  request: {
    params: Id,
    body: {
      content: {
        "application/json": { schema: DocsCopyIn },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "dry_run", content: { "application/json": { schema: DocsWidens } } },
    "201": { content: { "application/json": { schema: DocsPageSummary } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/pages/{id}/descendants",
  tags: ["docs"],
  summary: "The visible page tree below a page",
  description: "The pages below page id that you can view, nested to depth levels (1-5, default 1), each {id, title, icon, children}. A page you cannot view hides its whole subtree. At most 500 nodes: truncated is true when more exist and next_cursor is always null (read deeper parts with another call on a child). 404 not_found when the page is unknown, hidden from you or in the trash.",
  operationId: "docs.page_descendants",
  parameters: DepthParams,
  request: {
    params: Id,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsDescendants } } },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/docs/pages/{id}/forever",
  tags: ["docs"],
  summary: "Delete a trashed page and its subtree forever",
  description: "Delete trashed page id and every page under it forever (admin on the page): content, history, comments and attachments go, and the page ids are retired so a stale link or a retried create never lands on a new page (docs.page_create answers 409 docs_id_retired). Only trashed pages: 409 docs_not_trashed otherwise, also when a live page still sits under it. Cannot be undone. Was POST /trash/{id}/purge in v0.1.",
  operationId: "docs.trash_purge",
  "x-omz-destructive": true,
  request: {
    params: Id,
  },
  responses: {
    "204": {},
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/docs/pages/{id}/move",
  tags: ["docs"],
  summary: "Move or reorder a page with its subtree",
  description: "Move page id, with every page under it, to a new place: space_key (default its own space), parent_id (null = top level), and after_id or before_id among the siblings you can view there (default last). Needs edit on the page and on the destination. When the destination would let more people read the page, its former grants are pinned on it (access_pinned true, the page becomes restricted); a page admin may send inherit: true to take the destination's access instead. Errors: 409 docs_move_cycle (under itself), 422 docs_tree_too_deep (more than 100 levels), 409 docs_position_unavailable, 503 docs_tree_busy (retry).",
  operationId: "docs.page_move",
  request: {
    params: Id,
    body: {
      content: {
        "application/json": { schema: DocsMoveIn },
      },
      required: true,
    },
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsPlaced } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/docs/pages/{id}/ops",
  tags: ["docs"],
  summary: "Edit a page block by block (insert, replace, delete, move)",
  description: "Applies block ops in one transaction, all or none. Each op names the blocks it touches by block id (the attrs.blockId of a top-level node, or the <!-- b:ID --> markers of the Markdown read), so edits others make elsewhere on the page never conflict: insert after or before a block, replace, delete or move one. base_rev is optional: when sent, 409 docs_stale_rev if the page moved past it. Open editors see the ops at once; derived content refreshes before the answer. Answers content_rev, applied (ops applied), block_ids (inserted top-level blocks, in order) and stored: 200 once stored, 202 with stored false when applied but not stored yet (do not resend). Body up to 8 MiB. Needs edit on the page; writes an audit row. Errors: 400 docs_invalid_content, 403 without docs:write or edit, 404 for a page you cannot view, 409 docs_op_failed (a block id that is not on the page), 409 docs_block_not_editable, 409 docs_stale_rev, 422 docs_table_too_large, 503 db_busy (retry).",
  operationId: "docs.page_ops",
  "x-omz-destructive": true,
  request: {
    params: PageId,
    body: {
      content: {
        "application/json": { schema: OpsIn },
      },
      required: true,
    },
  },
  responses: {
    "200": { content: { "application/json": { schema: OpsWrote } } },
    "202": { content: { "application/json": { schema: OpsWrote } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/docs/pages/{id}/restore",
  tags: ["docs"],
  summary: "Restore a trashed page with the pages trashed with it",
  description: "Bring page id back from the trash with the whole group trashed with it (edit on the group's root). It returns to its old parent when that is live, else to the top level of its space (last). When the landing place would let more people read it, its former grants are pinned on it (access_pinned true); a page admin may send inherit: true to take the landing place's access instead. 409 docs_not_trashed for a live page; 404 not_found when unknown or hidden. Was POST /trash/{id}/restore in v0.1.",
  operationId: "docs.trash_restore",
  request: {
    params: Id,
    body: {
      description: "Optional",
      content: {
        "application/json": { schema: DocsRestoreIn },
      },
      required: true,
    },
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsPlaced } } },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/docs/pages/{id}/star",
  tags: ["docs"],
  summary: "Star a page",
  description: "Star page id for yourself so it shows in docs.favorites_list (idempotent; answers {starred: true}). Needs view on the page; a page in the trash cannot be starred (404 not_found, as for a hidden or unknown page). Stars are private: nobody else sees them.",
  operationId: "docs.favorite_add",
  request: {
    params: Id,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsStarred } } },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/docs/pages/{id}/star",
  tags: ["docs"],
  summary: "Unstar a page",
  description: "Remove your star from page id (idempotent; answers {starred: false}). Works on a page in the trash too; 404 not_found when the page is unknown or hidden from you.",
  operationId: "docs.favorite_remove",
  request: {
    params: Id,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsStarred } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/pages/{id}/state",
  tags: ["docs"],
  summary: "Read what a Yjs client lacks of a page's live document",
  description: "The page's live Yjs document as one base64 lib0 v1 update holding what a client with state vector sv (base64, lib0 v1) lacks; without sv, the whole document. Everything applied to the room is stored first. For clients that sync without the live socket. Needs view on the page. Writes nothing. Errors: 400 docs_bad_state_vector, 403 without docs:read, 404 for a page you cannot view, 503 room_store_slow when the room's edits are not stored within 10 seconds (retry).",
  operationId: "docs.page_state",
  request: {
    params: PageId,
    query: StateQuery,
  },
  responses: {
    "200": { content: { "application/json": { schema: StateOut } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/pages/{id}/versions",
  tags: ["docs"],
  summary: "List a page's saved versions, newest first",
  description: "The page's immutable snapshots, newest first: number, kind (auto, named, restore, import or agent), label, the title at the time, author, via_agent, restored_from, content_rev and created_at. Paged by number: limit 1 to 200 (default 50), next_cursor for the next page. Needs view on the page. Writes nothing. Errors: 400 for a bad cursor, 403 without docs:read, 404 for a page you cannot view.",
  operationId: "docs.revisions_list",
  request: {
    params: PageId,
    query: VersionsQuery,
  },
  responses: {
    "200": { content: { "application/json": { schema: Versions } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/docs/pages/{id}/versions",
  tags: ["docs"],
  summary: "Save the page's current content as a named version",
  description: "Takes a named snapshot of the page as it is now (content, title, Yjs state), even when the latest version holds the same content. label is 1 to 200 characters after trimming. Needs edit on the page; writes an audit row. Returns the new version (201). Errors: 400 docs_version_label, 403 without docs:write or edit, 404 for a page you cannot view, 409 for a page in an archived space.",
  operationId: "docs.revision_create",
  request: {
    params: PageId,
    body: {
      content: {
        "application/json": { schema: NamedIn },
      },
      required: true,
    },
  },
  responses: {
    "201": { content: { "application/json": { schema: Version } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/pages/{id}/versions/{n}",
  tags: ["docs"],
  summary: "Read one saved version of a page as JSON, Markdown, HTML or text",
  description: "Version n with its metadata and content in format json (ProseMirror JSON, default), markdown (with <!-- b:ID --> block markers unless block_ids=false), html or text. Links to pages you cannot view render without their titles. Needs view on the page. Writes nothing. Errors: 403 without docs:read, 404 for a page you cannot view or a version it does not have.",
  operationId: "docs.revision_get",
  request: {
    params: PageVersion,
    query: VersionQuery,
  },
  responses: {
    "200": { content: { "application/json": { schema: VersionDoc } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/pages/{id}/versions/{n}/diff",
  tags: ["docs"],
  summary: "Compare a saved version with another version or the current page",
  description: "Top-level blocks that differ from version n to version `against` (a number) or to the current content (against=head, the default), matched by block id, in reading order of the newer side: kind (added, removed, changed or moved), block_id, before and after (ProseMirror nodes), and for changed blocks text: word runs [\"=\" | \"+\" | \"-\", text]. title_changed compares the titles. Needs view on the page. Writes nothing. Errors: 400 when against is neither a number nor head, 403 without docs:read, 404 for a page you cannot view or a missing version.",
  operationId: "docs.revision_diff",
  request: {
    params: PageVersion,
    query: DiffQuery,
  },
  responses: {
    "200": { content: { "application/json": { schema: Diff } } },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/docs/pages/{id}/versions/{n}/label",
  tags: ["docs"],
  summary: "Take the name off a saved version",
  description: "Clears version n's label. The version itself, its content and its place in the history stay as they were; only the name goes. A version without a name answers as it is. Needs edit on the page; writes an audit row. Returns the version. Errors: 403 without docs:write or edit, 404 for a page you cannot view or a version it does not have, 409 for a page in an archived space.",
  operationId: "docs.revision_unname",
  request: {
    params: PageVersion,
  },
  responses: {
    "200": { content: { "application/json": { schema: Version } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/docs/pages/{id}/versions/{n}/restore",
  tags: ["docs"],
  summary: "Restore a saved version's content onto the page",
  description: "Restores version n's content only (never the title, parent, position or access). The current content is saved first as a restore version that records restored_from = n, then version n is written through the same path as a content write: open editors see it at once and derived content refreshes before the answer. A head that already holds version n is a 200 no-op. 202 with stored false when the write is applied but not stored yet (do not resend). Needs edit on the page; writes audit rows. Errors: 403 without docs:write or edit, 404 for a page you cannot view or a version it does not have, 409 docs_stale_rev when the page changed meanwhile (retry), 503 db_busy (retry).",
  operationId: "docs.revision_restore",
  "x-omz-destructive": true,
  request: {
    params: PageVersion,
  },
  responses: {
    "200": { content: { "application/json": { schema: Restored } } },
    "202": { content: { "application/json": { schema: Restored } } },
  },
});
