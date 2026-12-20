/**
 * Docs operations for spaces, page trees, stars, recent pages, templates, trash, principals, `me`, and `resolve`.
 */
import {
  DocsMe,
  DocsPage,
  DocsPrincipalPage,
  DocsResolved,
  DocsSpace,
  DocsSpaceAccess,
  DocsSpaceDeleted,
  DocsSpacePage,
  DocsStarred,
  DocsStarredPage,
  DocsTemplate,
  DocsTemplatePage,
  DocsTemplateWidens,
  DocsTrashPage,
  DocsTree,
  DocsVisitPage,
  DocsWatchOut,
} from "./answers.ts";
import { Id, SpaceKey } from "./params.ts";
import { registry } from "./registry.ts";
import {
  ConfirmParams,
  DocsNewSpace,
  DocsNewTemplate,
  DocsSpaceAccessIn,
  DocsSpacePatch,
  DocsTemplatePatch,
  DocsUseTemplate,
  ListQuery,
  PrincipalQuery,
  RecentQuery,
  ResolveQuery,
  SpacesQuery,
  TemplatesQuery,
  TrashQuery,
  TreeParams,
} from "./requests.ts";

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/me",
  tags: ["docs"],
  summary: "Who you are to Docs, your personal space and the server's limits",
  description: "Who you are to Docs: person (id, email, name), principals (exactly the keys page and space access is checked against: everyone, person:<id>, your department, teams, groups and roles), super_admin, your personal space (a ~name space only you can see, made on your first call here; server admins never see anyone else's), default_space_key, counts.starred, schema_version and limits (max_depth, max_content_bytes, max_message_bytes, max_table_cells, max_body_bytes, max_copy_pages, max_title_chars) so a client can refuse before sending. 403 docs_verified_required for anyone who is not an active person.",
  operationId: "docs.me_get",
  responses: {
    "200": { content: { "application/json": { schema: DocsMe } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/principals",
  tags: ["docs"],
  summary: "List the principals a grant can name",
  description: "List the principals a grant can name, for page_access_update and space_access_update: everyone, active people (person:<uuid>), departments, teams and groups (department:<uuid>, team:<uuid>, group:<uuid>) and roles (role:<name>), departments with their active head counts. q matches a name, an email or a role (prefix matches first; blank lists the first ones); kinds picks person, department, team, group, role (default all but role; everyone matches whenever q does). Returns items (principal: the key to send in grants, kind, id, label, sublabel, avatar_url, member_count) and next_cursor. Writes nothing. Needs an active person (docs_verified_required otherwise). Use page_access_get first when you need a page's or space's current grants.",
  operationId: "docs.principals_list",
  request: {
    query: PrincipalQuery,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsPrincipalPage } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/recent",
  tags: ["docs"],
  summary: "List the pages you visited or edited lately",
  description: "List the pages you visited or edited lately, newest first: each a page summary plus visited_at (the later of your last visit and your last edit). edited=true lists only pages you edited, by edit time; space limits it to one space (its key). Only pages you can view now are listed. Reading a page with docs.page_get records a visit unless visit=false. Paged with limit (1-200) and cursor. Was GET /me/recent in v0.1.",
  operationId: "docs.recent_list",
  request: {
    query: RecentQuery,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsVisitPage } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/resolve",
  tags: ["docs"],
  summary: "Find the page a link points to",
  description: "Find the page a link names, when you can view it: this server's page links (/docs/pages/{id}, /docs/d/{id}), the older /app/docs/{key}/{id}, /d/{id} and omegastar://docs/{key}/{id} forms and a bare page id. An older space link, /app/docs/{key} or omegastar://docs/{key}, names the space's home page; a v0.1 space key works too. Answers page (id, title, icon, space_key) or null; restricted is always false, so an unknown page and one you cannot view look the same. 400 bad_request without url or with one over 8192 characters.",
  operationId: "docs.resolve",
  request: {
    query: ResolveQuery,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsResolved } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/spaces",
  tags: ["docs"],
  summary: "List the spaces you can see",
  description: "List the Docs spaces you can see, newest first: spaces whose access list reaches you, and spaces where at least one page is shared with you (partial true, my_level null). Your own personal space is included; nobody else's ever is, server admins included. Filters: q (name anywhere, key prefix), kind (team, personal, archive), starred, include_archived (default false). Each item carries my_level, page_count (pages you can view), starred, watching and home_page_id. Paged with limit (1-200) and cursor.",
  operationId: "docs.spaces_list",
  request: {
    query: SpacesQuery,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsSpacePage } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/docs/spaces",
  tags: ["docs"],
  summary: "Create a team space",
  description: "Create a team space with key (2-16 characters: an upper-case letter, then upper-case letters or digits), name (1-200), description (up to 4000) and icon. It starts with an Overview home page and the access list in grants, or by default everyone view, you admin and your department edit; grants must keep you an admin. kind personal answers your personal space instead (200, made on first use). Errors: 400 docs_space_key_invalid or docs_space_key_taken, 409 docs_id_taken, 422 docs_principal_form or docs_unknown_principals.",
  operationId: "docs.space_create",
  request: {
    body: {
      content: {
        "application/json": { schema: DocsNewSpace },
      },
      required: true,
    },
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsSpace } } },
    "201": { content: { "application/json": { schema: DocsSpace } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/spaces/{key}",
  tags: ["docs"],
  summary: "Get one space with its home page",
  description: "Get the space key as you see it: name, description, icon, kind, my_level (null when you see it only through pages shared with you), page_count, starred, watching and home_page (its summary, when you can view it). Answers an ETag; send If-None-Match for 304 Not Modified. 404 not_found when the space is unknown, deleted, someone else's personal space, or holds nothing you can view.",
  operationId: "docs.space_get",
  request: {
    params: SpaceKey,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsSpace } } },
    "304": { description: "Not modified" },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/docs/spaces/{key}",
  tags: ["docs"],
  summary: "Delete a space (server admins can restore it)",
  description: "Soft-delete space key with all its pages (space admins). Pass confirm equal to the key, else 400 docs_confirm_required. The space and its pages disappear for everyone; a server admin can bring it back with docs.space_restore. A personal space is never deleted (409 docs_personal_space_kept). 403 docs_level_required below admin.",
  operationId: "docs.space_delete",
  "x-omz-destructive": true,
  parameters: ConfirmParams,
  request: {
    params: SpaceKey,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsSpaceDeleted } } },
  },
});

registry.registerPath({
  method: "patch",
  path: "/api/v1/docs/spaces/{key}",
  tags: ["docs"],
  summary: "Change a space's name, description, icon, home page or archive state",
  description: "Change the settings of space key (space admins): name, description, icon (empty string clears), home_page_id and archived (true archives: only admins change anything in it; false unarchives). Absent fields stay; only fields that really change are written and audited. home_page_id must name a live page of this space that everyone who can view the space can view (else 422 docs_home_page_invalid). 403 docs_level_required below admin.",
  operationId: "docs.space_update",
  request: {
    params: SpaceKey,
    body: {
      content: {
        "application/json": { schema: DocsSpacePatch },
      },
      required: true,
    },
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsSpace } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/spaces/{key}/access",
  tags: ["docs"],
  summary: "Read who can open a space",
  description: "Read who can open space key and every page of it that is not restricted: grants (each a principal key such as everyone, person:<uuid>, department:<uuid>, team:<uuid>, group:<uuid> or role:<name>, with a level view < comment < edit < admin, its current label, and gone for a unit that no longer exists), my_level and can_manage. Needs view on the space (403 docs_level_required when you see it only through some of its pages, 404 not_found when you see none). Answers etag in the body and the ETag header; send it back when you change the list.",
  operationId: "docs.space_access_get",
  request: {
    params: SpaceKey,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsSpaceAccess } } },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/docs/spaces/{key}/access",
  tags: ["docs"],
  summary: "Replace who can open a space",
  description: "Replace who can open space key (space admins): send the whole grants list, never a partial change, with if_match set to the etag you read (or an If-Match header; a stale one is 409 docs_access_stale). One admin grant must remain (409 docs_acl_no_admin) and it must cover you (409 docs_acl_lockout); a server admin may pass force to leave themselves out. A personal space names only its owner (409 docs_personal_space_private). New principals must name someone (422 docs_principal_form / docs_unknown_principals). People the change adds by person key hear that the space home page was shared with them. Sockets that lost access close at once.",
  operationId: "docs.space_access_update",
  "x-omz-destructive": true,
  request: {
    params: SpaceKey,
    body: {
      content: {
        "application/json": { schema: DocsSpaceAccessIn },
      },
      required: true,
    },
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsSpaceAccess } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/docs/spaces/{key}/restore",
  tags: ["docs"],
  summary: "Restore a deleted space (server admins)",
  description: "Bring back the deleted space key with all its pages as they were (server admins only; 403 otherwise). 404 not_found when no deleted space has that key. Answers the restored space.",
  operationId: "docs.space_restore",
  request: {
    params: SpaceKey,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsSpace } } },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/docs/spaces/{key}/star",
  tags: ["docs"],
  summary: "Star a space",
  description: "Star space key for yourself so it shows in docs.favorites_list and in docs.spaces_list with starred=true (idempotent; answers {starred: true}). Any space you can see, including one you see only through a shared page. 404 not_found when it is unknown or hidden from you.",
  operationId: "docs.space_star",
  request: {
    params: SpaceKey,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsStarred } } },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/docs/spaces/{key}/star",
  tags: ["docs"],
  summary: "Unstar a space",
  description: "Remove your star from space key (idempotent; answers {starred: false}). 404 not_found when the space is unknown or hidden from you.",
  operationId: "docs.space_unstar",
  request: {
    params: SpaceKey,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsStarred } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/spaces/{key}/tree",
  tags: ["docs"],
  summary: "The page tree of a space",
  description: "The whole page tree of space key as you see it, in one answer: items sorted by (parent_id, position), each with id, parent_id, position, title, icon, child_count, restricted, status and detached (its real parent is hidden from you, so it hangs under the nearest page you can view). Archived pages only with include=archived. Not paged: next_cursor is always null, and the tree holds at most 20000 pages and 100 levels; past 20000 truncated is true and the rest is reached with docs.page_children. tree_rev and the ETag hash only what you see; send If-None-Match for 304.",
  operationId: "docs.page_list",
  parameters: TreeParams,
  request: {
    params: SpaceKey,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsTree } } },
    "304": { description: "Not modified" },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/docs/spaces/{key}/watch",
  tags: ["docs"],
  summary: "Watch a space",
  description: "Start watching a space you can open: you hear about new comment threads and edits by others on every page of it you can view. Watching again changes nothing. Returns {watching: true}.",
  operationId: "docs.space_watch",
  request: {
    params: SpaceKey,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsWatchOut } } },
    "404": { description: "No such space you can open" },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/docs/spaces/{key}/watch",
  tags: ["docs"],
  summary: "Stop watching a space",
  description: "Stop watching a space you can open; pages you watch on their own stay watched. Returns {watching: false}.",
  operationId: "docs.space_unwatch",
  request: {
    params: SpaceKey,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsWatchOut } } },
    "404": { description: "No such space you can open" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/starred",
  tags: ["docs"],
  summary: "List your starred pages and spaces",
  description: "List the pages and spaces you starred, newest star first: each item has kind (page or space), page (a page summary) or space, and starred_at. Only what you can still view is listed; a star on a page you lost access to stays stored but hidden. Paged with limit (1-200) and cursor. Was GET /me/favorites in v0.1.",
  operationId: "docs.favorites_list",
  request: {
    query: ListQuery,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsStarredPage } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/templates",
  tags: ["docs"],
  summary: "List templates",
  description: "List the global templates, plus with space (a key) that space's templates (view on it), newest first, without content (docs.template_get reads it). category filters (meeting-notes, decision, how-to, ...). Paged with limit (1-200) and cursor. 404 not_found for a space you cannot view.",
  operationId: "docs.templates_list",
  request: {
    query: TemplatesQuery,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsTemplatePage } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/docs/templates",
  tags: ["docs"],
  summary: "Create a template from JSON, Markdown or a page",
  description: "Create a template in space_key (space admins) or, without it, a global one (server admins): name (1-200), description (up to 2000), icon, category (default general), and content as ProseMirror JSON, markdown, or from_page_id (edit on that page; its current content). From a page, when the template's audience (the space's viewers, or everyone for a global template) could read more than the page, the create is refused with 409 docs_template_widens: send widen: true (admin on the page) to save it anyway. dry_run: true answers 200 {\"widens\": bool} without writing. Answers 201 with the template.",
  operationId: "docs.template_create",
  request: {
    body: {
      content: {
        "application/json": { schema: DocsNewTemplate },
      },
      required: true,
    },
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsTemplateWidens } } },
    "201": { content: { "application/json": { schema: DocsTemplate } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/docs/templates/{id}",
  tags: ["docs"],
  summary: "Get a template with its content",
  description: "Get template id with its content (ProseMirror JSON). A space template needs view on its space; 404 not_found when it is unknown, deleted or in a space you cannot view.",
  operationId: "docs.template_get",
  request: {
    params: Id,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsTemplate } } },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/docs/templates/{id}",
  tags: ["docs"],
  summary: "Delete a template",
  description: "Delete template id (space admins for a space template, server admins for a global one). Pages already made from it stay as they are. Idempotent in effect: a deleted template answers 404 not_found.",
  operationId: "docs.template_delete",
  request: {
    params: Id,
  },
  responses: {
    "204": {},
  },
});

registry.registerPath({
  method: "patch",
  path: "/api/v1/docs/templates/{id}",
  tags: ["docs"],
  summary: "Change a template",
  description: "Change template id (space admins for a space template, server admins for a global one): name, description, icon (empty string clears), category, and content as ProseMirror JSON or markdown (not both). Absent fields stay. Pages already made from it do not change. 403 docs_level_required below admin.",
  operationId: "docs.template_update",
  request: {
    params: Id,
    body: {
      content: {
        "application/json": { schema: DocsTemplatePatch },
      },
      required: true,
    },
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsTemplate } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/docs/templates/{id}/use",
  tags: ["docs"],
  summary: "Make a page from a template",
  description: "Make a page from template id in space_key under parent_id (null = the top level), placed after_id or before_id, titled title (default the template's name). Same rules as docs.page_create with template_id: edit on the destination; a space template needs view on its own space, and admin there to use it in another space. Answers 201 with the new page (format none).",
  operationId: "docs.template_use",
  request: {
    params: Id,
    body: {
      content: {
        "application/json": { schema: DocsUseTemplate },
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
  path: "/api/v1/docs/trash",
  tags: ["docs"],
  summary: "List a space's trash",
  description: "List the trash groups of space (its key; required unless you are a server admin, who may list every space) whose root page you can view, newest first: the root's summary, deleted_at, deleted_by and descendants (the group's other pages you can view, which come back with it). Paged with limit (1-200) and cursor. 400 docs_space_required without space.",
  operationId: "docs.trash_list",
  request: {
    query: TrashQuery,
  },
  responses: {
    "200": { content: { "application/json": { schema: DocsTrashPage } } },
  },
});
