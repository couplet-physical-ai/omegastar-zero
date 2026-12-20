/**
 * These zod schemas define answer shapes and descriptions for Docs operations. Routes build the answers as
 * TypeScript objects. The generated document uses descriptions from the Rust module's utoipa schema.
 */
import { z } from "zod";

import { f64Num, i32, i64, u32, u64, usize } from "../../../core/index.ts";
import type * as access from "../access.ts";
import type * as contentRoutes from "../content_routes.ts";
import type * as copy from "../copy.ts";
import type * as grants from "../db/grants.ts";
import type * as diff from "../diff.ts";
import type * as health from "../health.ts";
import type * as limits from "../limits.ts";
import type * as accessRequests from "../m3/access_requests/index.ts";
import type * as attachments from "../m3/attachments/index.ts";
import type * as commentReads from "../m3/comment_reads.ts";
import type * as comments from "../m3/comments/index.ts";
import type * as events from "../m3/events/filter.ts";
import type * as labels from "../m3/labels/index.ts";
import type * as reactions from "../m3/reactions.ts";
import type * as search from "../m3/search/index.ts";
import type * as quick from "../m3/search/quick.ts";
import type * as me from "../me.ts";
import type * as moves from "../moves.ts";
import type * as pageReads from "../page_reads.ts";
import type * as pages from "../pages.ts";
import type * as principals from "../principals.ts";
import type * as recent from "../recent.ts";
import type * as resolve from "../resolve.ts";
import type * as spaces from "../spaces.ts";
import type * as stars from "../stars.ts";
import type * as templates from "../templates.ts";
import type * as trash from "../trash.ts";
import type * as tree from "../tree.ts";
import type * as unfurl from "../unfurl/index.ts";
import type * as versions from "../versions.ts";
import type * as restore from "../versions/restore.ts";
import type * as watch from "../watch.ts";
import { type Answer, object, objectOrNull, registry } from "./registry.ts";
import { DocsLevel, DocsReactionTarget, ReadFormat } from "./requests.ts";

export const Attachment = registry.register("Attachment", z.object({
  "id": z.uuid(),
  "page_id": z.uuid(),
  "blob_id": z.uuid().describe("The file id, as `files/{blob_id}` in page content"),
  "filename": z.string(),
  "mime": z.string(),
  "size": i64(),
  "sha256": z.string().describe("Hex SHA-256 of the bytes"),
  "via_agent": z.boolean(),
  "created_at": z.iso.datetime(),
  "url": z.string().describe("`/api/v1/docs/attachments/{id}/content`"),
  "created_by": objectOrNull().optional(),
  "height": i32().nullable().optional(),
  "width": i32().nullable().describe("Natural pixel size (images only)").optional(),
}) satisfies z.ZodType<Answer<attachments.Attachment>>);

export const Attachments = registry.register("Attachments", z.object({
  "items": z.array(Attachment),
  "next_cursor": z.string().nullable().optional(),
}) satisfies z.ZodType<Answer<attachments.Attachments>>);

export const BlockChange = registry.register("BlockChange", z.object({
  "kind": z.string().describe("added | removed | changed | moved"),
  "block_id": z.string(),
  "after": objectOrNull().describe("The block in the newer side (`ProseMirror` node)").optional(),
  "before": objectOrNull().describe("The block in the older side (`ProseMirror` node)").optional(),
  "text": z.array(z.array(z.string())).nullable().describe("Changed blocks only: word runs `[\"=\" | \"+\" | \"-\", text]`").optional(),
}).describe("One top-level block that differs.") satisfies z.ZodType<Answer<diff.BlockChange>>);

export const ContentOut = registry.register("ContentOut", z.object({
  "changed_blocks": usize(),
  "stored": z.boolean().describe("false: applied and live but not stored yet (202); it is stored shortly, do not resend"),
  "content_rev": i64().nullable().describe("null while the write is not stored yet (202), or when its derive did not finish in time (it still lands)").optional(),
  "version": i32().nullable().describe("The snapshot taken before the write, if any").optional(),
}));

export const DiffTo = registry.register("DiffTo", z.union([
  i32(),
  z.string(),
]).describe("The right-hand side of a diff: a version number or \"head\".") satisfies z.ZodType<Answer<versions.DiffTo>>);

export const Diff = registry.register("Diff", z.object({
  "from": i32(),
  "to": DiffTo.describe("A version number or \"head\""),
  "changes": z.array(BlockChange),
  "title_changed": z.boolean(),
}) satisfies z.ZodType<Answer<versions.Diff>>);

export const DocsAccessAsked = registry.register("DocsAccessAsked", z.object({
  "requested": z.boolean(),
}).describe("Your request went in, or nothing happened; the answer is the same either way.") satisfies z.ZodType<Answer<accessRequests.Asked>>);

export const DocsAccessRequest = registry.register("DocsAccessRequest", z.object({
  "id": z.uuid(),
  "page_title": z.string(),
  "space_key": z.string(),
  "person": object().describe("The requester."),
  "level": z.string().describe("view | comment | edit"),
  "message": z.string(),
  "status": z.string().describe("pending | granted | denied"),
  "created_at": z.iso.datetime(),
  "decided_by": objectOrNull().optional(),
  "page_id": z.uuid().nullable().optional(),
}) satisfies z.ZodType<Answer<accessRequests.AccessRequest>>);

export const DocsAccessRequestPage = registry.register("DocsAccessRequestPage", z.object({
  "items": z.array(DocsAccessRequest),
  "next_cursor": z.string().nullable().optional(),
}).describe("One page of requests.") satisfies z.ZodType<Answer<accessRequests.AccessRequestPage>>);

export const DocsPageRef = registry.register("DocsPageRef", z.object({
  "id": z.uuid(),
  "title": z.string(),
  "space_key": z.string(),
  "icon": z.string().nullable().optional(),
}).describe("A page named in a path or a list of links.") satisfies z.ZodType<Answer<pageReads.PageRef>>);

export const DocsSpaceRef = registry.register("DocsSpaceRef", z.object({
  "id": z.uuid(),
  "key": z.string(),
  "name": z.string(),
  "icon": z.string().nullable().optional(),
}).describe("A space named in a reference.") satisfies z.ZodType<Answer<me.SpaceRef>>);

export const DocsAccessSource = registry.register("DocsAccessSource", z.object({
  "kind": z.string().describe("space | page"),
  "space": DocsSpaceRef,
  "page": z.union([
    DocsPageRef.describe("The restricted page whose list applies; null for kind space or when that page is hidden from you."),
    z.null(),
  ]).optional(),
}).describe("Where a page's access comes from.") satisfies z.ZodType<Answer<access.Inherits>>);

export const DocsAncestors = registry.register("DocsAncestors", z.object({
  "items": z.array(DocsPageRef).describe("Root first; ancestors you cannot view are skipped."),
}).describe("A page's path, root first.") satisfies z.ZodType<Answer<pageReads.Ancestors>>);

export const DocsChildNode: z.ZodType<Answer<pageReads.ChildNode>> = registry.register("DocsChildNode", z.object({
  "id": z.uuid(),
  "title": z.string(),
  "children": z.array(z.lazy(() => DocsChildNode)).nullable().optional(),
  "icon": z.string().nullable().optional(),
}).describe("A node of the descendants tree."));

export const DocsPerson = registry.register("DocsPerson", z.object({
  "id": z.uuid(),
  "email": z.string(),
  "name": z.string(),
  "avatar_url": z.string().nullable().describe("Their People photo, when they have one.").optional(),
}).describe("A person as docs responses show them.") satisfies z.ZodType<Answer<principals.Person>>);

export const DocsReaction = registry.register("DocsReaction", z.object({
  "emoji": z.string(),
  "count": i64(),
  "mine": z.boolean(),
}).describe("One emoji on a target: how many people chose it and whether you did.") satisfies z.ZodType<Answer<reactions.Reaction>>);

export const DocsCommentResolved = registry.register("DocsCommentResolved", z.object({
  "at": z.iso.datetime(),
  "by": z.union([
    DocsPerson,
    z.null(),
  ]).optional(),
}) satisfies z.ZodType<Answer<comments.Resolved>>);

export const DocsThreadComment: z.ZodType<Answer<comments.Comment>> = registry.register("DocsThreadComment", z.object({
  "id": z.uuid(),
  "page_id": z.uuid(),
  "thread_id": z.uuid(),
  "kind": z.string().describe("page | inline"),
  "body": object().describe("The `ProseMirror` doc; empty once deleted."),
  "body_text": z.string(),
  "markdown": z.string().describe("The body as Markdown, mentions as `@[Name](person:<uuid>)`."),
  "via_agent": z.boolean().describe("Written by an agent through MCP."),
  "created_at": z.iso.datetime(),
  "deleted": z.boolean(),
  "reactions": z.array(DocsReaction),
  "anchor": objectOrNull().optional(),
  "author": z.union([
    DocsPerson,
    z.null(),
  ]).optional(),
  "edited_at": z.iso.datetime().nullable().optional(),
  "parent_id": z.uuid().nullable().optional(),
  "replies": z.array(z.lazy(() => DocsThreadComment)).nullable().describe("Thread roots in a list: their replies, oldest first, at most 100.").optional(),
  "reply_count": i64().nullable().optional(),
  "resolved": z.union([
    DocsCommentResolved.describe("Thread roots only."),
    z.null(),
  ]).optional(),
}).describe("One comment; thread roots in a list carry their replies."));

export const DocsCommentPage = registry.register("DocsCommentPage", z.object({
  "items": z.array(z.lazy(() => DocsThreadComment)),
  "next_cursor": z.string().nullable().optional(),
}).describe("One page of threads.") satisfies z.ZodType<Answer<commentReads.CommentPage>>);

export const DocsCounts = registry.register("DocsCounts", z.object({
  "starred": i64().describe("Pages and spaces you starred and can still view."),
}).describe("What your lists hold.") satisfies z.ZodType<Answer<me.Counts>>);

export const DocsDescendants = registry.register("DocsDescendants", z.object({
  "items": z.array(z.lazy(() => DocsChildNode)),
  "truncated": z.boolean(),
  "next_cursor": z.string().nullable().describe("Always null: the answer is capped at 500 nodes instead (see `truncated`).").optional(),
}).describe("The visible tree below a page.") satisfies z.ZodType<Answer<pageReads.Descendants>>);

export const DocsGrant = registry.register("DocsGrant", z.object({
  "principal": z.string(),
  "kind": z.string().describe("everyone | person | department | team | group | role"),
  "label": z.string().describe("The current name."),
  "level": DocsLevel,
  "gone": z.boolean().nullable().describe("True for a department, team or group that is gone: it confers nothing. Absent otherwise.").optional(),
  "member_count": i64().nullable().describe("Active people it covers now, where known: everyone and departments.").optional(),
  "person": z.union([
    DocsPerson.describe("The person a person grant names; null when People does not list them."),
    z.null(),
  ]).optional(),
  "value": z.string().nullable().describe("What the key names after its kind: an id, or a role name (null for everyone).").optional(),
}).describe("A stored grant with its current label.") satisfies z.ZodType<Answer<grants.Grant>>);

export const DocsLimits = registry.register("DocsLimits", z.object({
  "max_depth": i32(),
  "max_content_bytes": usize(),
  "max_message_bytes": usize(),
  "max_table_cells": usize(),
  "max_body_bytes": usize(),
  "max_copy_pages": usize(),
  "max_title_chars": usize(),
}).describe("What `docs.me_get` reports.") satisfies z.ZodType<Answer<limits.Limits>>);

export const Provider = registry.register("Provider", z.enum(["web","docs"]) satisfies z.ZodType<Answer<unfurl.Provider>>);

export const DocsLinkPreview = registry.register("DocsLinkPreview", z.object({
  "url": z.string(),
  "canonical_url": z.string(),
  "provider": Provider,
  "provider_label": z.string(),
  "kind": z.string(),
  "fetched_at": z.iso.datetime(),
  "restricted": z.boolean().describe("An internal link you cannot open: no title is given"),
  "favicon_url": z.string().nullable().describe("A signed same-origin proxy path").optional(),
  "image": z.string().nullable().describe("A signed same-origin proxy path (`/api/v1/docs/unfurl/image?u=…&sig=…`)").optional(),
  "image_height": u32().nullable().optional(),
  "image_width": u32().nullable().optional(),
  "page_id": z.uuid().nullable().describe("The page, when the link is to a page you can view").optional(),
  "site_name": z.string().nullable().optional(),
  "summary": z.string().nullable().optional(),
  "title": z.string().nullable().optional(),
}).describe("A link card.") satisfies z.ZodType<Answer<unfurl.LinkPreview>>);

export const DocsMePerson = registry.register("DocsMePerson", z.object({
  "id": z.uuid(),
  "email": z.string(),
  "name": z.string(),
}).describe("You, as People lists you.") satisfies z.ZodType<Answer<me.MePerson>>);

export const DocsMe = registry.register("DocsMe", z.object({
  "person": DocsMePerson,
  "principals": z.array(z.string()).describe("Exactly the keys your access is checked against."),
  "super_admin": z.boolean(),
  "counts": DocsCounts,
  "schema_version": u64().describe("The document schema version writes are validated against."),
  "limits": DocsLimits,
  "default_space_key": z.string().nullable().optional(),
  "personal_space": z.union([
    DocsSpaceRef.describe("Null only when it could not be made just now (the next call tries again)."),
    z.null(),
  ]).optional(),
}).describe("What `docs.me_get` answers.") satisfies z.ZodType<Answer<me.Me>>);

export const DocsPersonRef = registry.register("DocsPersonRef", z.object({
  "id": z.uuid(),
  "email": z.string(),
  "name": z.string(),
  "avatar_url": z.string().nullable().optional(),
}).describe("A person as lists show them.") satisfies z.ZodType<Answer<pageReads.PersonRef>>);

export const DocsPageSummary = registry.register("DocsPageSummary", z.object({
  "id": z.uuid(),
  "space_id": z.uuid(),
  "space_key": z.string(),
  "position": z.string(),
  "title": z.string(),
  "status": z.string(),
  "restricted": z.boolean(),
  "child_count": i64(),
  "edited_at": z.iso.datetime(),
  "excerpt": z.string().nullable().optional(),
  "icon": z.string().nullable().optional(),
  "parent_id": z.uuid().nullable().optional(),
  "updated_by": z.union([
    DocsPersonRef,
    z.null(),
  ]).optional(),
}).describe("A page in lists. `parent_id` is null when the parent is hidden from you.") satisfies z.ZodType<Answer<pageReads.PageSummary>>);

export const DocsVerified = registry.register("DocsVerified", z.object({
  "at": z.iso.datetime(),
  "by": z.union([
    DocsPersonRef,
    z.null(),
  ]).optional(),
}).describe("Who verified a page and when.") satisfies z.ZodType<Answer<pages.Verified>>);

export const DocsPage = registry.register("DocsPage", DocsPageSummary.and(z.object({
  "space": DocsSpaceRef,
  "ancestors": z.array(DocsPageRef).describe("Root first; ancestors you cannot view are skipped."),
  "width": z.string(),
  "created_at": z.iso.datetime(),
  "updated_at": z.iso.datetime(),
  "content_rev": i64(),
  "outline": z.array(object()),
  "my_level": DocsLevel,
  "starred": z.boolean(),
  "watching": z.boolean(),
  "labels": z.array(z.string()).describe("The page's label names, sorted as the label writes answer them. Since 0.3.0."),
  "format": z.string(),
  "content": object(),
  "schema_version": u64(),
  "created_by": z.union([
    DocsPersonRef,
    z.null(),
  ]).optional(),
  "owner": z.union([
    DocsPersonRef,
    z.null(),
  ]).optional(),
  "verified": z.union([
    DocsVerified,
    z.null(),
  ]).optional(),
})).describe("A page with its metadata and content.") satisfies z.ZodType<Answer<Omit<pages.DocPage, "outline">>>);

export const DocsPageAccess = registry.register("DocsPageAccess", z.object({
  "restricted": z.boolean(),
  "inherits_from": DocsAccessSource,
  "grants": z.array(DocsGrant).describe("The list in effect, its own or inherited."),
  "space_admins": z.array(DocsGrant).describe("They always have admin."),
  "my_level": DocsLevel,
  "can_manage": z.boolean(),
  "etag": z.string().describe("Changes whenever the grants, the restriction or the space admins change; send it back as `if_match`."),
  "stored_pending": z.boolean().describe("Only on a change, only when true: live edits accepted before it were not stored within 5 s.").optional(),
}).describe("Who can open a page.") satisfies z.ZodType<Answer<access.PageAccessOut>>);

export const DocsPageSummaries = registry.register("DocsPageSummaries", z.object({
  "items": z.array(DocsPageSummary),
  "next_cursor": z.string().nullable().optional(),
}).describe("One page of page summaries.") satisfies z.ZodType<Answer<pageReads.Summaries>>);

export const DocsPlaced = registry.register("DocsPlaced", DocsPageSummary.and(z.object({
  "access_pinned": z.boolean().describe("True: the new place would have widened access, so the page kept its former grants (now restricted)."),
})).describe("A moved or restored page at its new place, and whether its former grants were pinned on it.") satisfies z.ZodType<Answer<moves.Placed>>);

export const DocsPrincipal = registry.register("DocsPrincipal", z.object({
  "principal": z.string().describe("The key to send in grants."),
  "kind": z.string(),
  "label": z.string().describe("The current name."),
  "avatar_url": z.string().nullable().optional(),
  "id": z.uuid().nullable().describe("The person's or unit's id (null for everyone and roles).").optional(),
  "member_count": i64().nullable().describe("Active people it covers, where known: everyone and departments.").optional(),
  "sublabel": z.string().nullable().describe("A person's email.").optional(),
}).describe("Something a grant can name.") satisfies z.ZodType<Answer<Omit<principals.Principal, "rank" | "toJSON">>>);

export const DocsPrincipalPage = registry.register("DocsPrincipalPage", z.object({
  "items": z.array(DocsPrincipal),
  "next_cursor": z.string().nullable().optional(),
}) satisfies z.ZodType<Answer<{ items: Omit<principals.Principal, "rank" | "toJSON">[]; next_cursor: string | null }>>);

export const DocsReactions = registry.register("DocsReactions", z.object({
  "target_kind": DocsReactionTarget,
  "target_id": z.uuid(),
  "reactions": z.array(DocsReaction),
}).describe("A target's reactions after the change.") satisfies z.ZodType<Answer<reactions.Reactions>>);

export const DocsResolved = registry.register("DocsResolved", z.object({
  "restricted": z.boolean().describe("Always false: whether a page you cannot view exists is never revealed."),
  "page": z.union([
    DocsPageRef,
    z.null(),
  ]).optional(),
}).describe("Unknown and hidden pages answer the same: `page: null, restricted: false`.") satisfies z.ZodType<Answer<resolve.Resolved>>);

export const DocsSpace = registry.register("DocsSpace", z.object({
  "id": z.uuid(),
  "key": z.string(),
  "name": z.string(),
  "description": z.string(),
  "kind": z.string().describe("team | personal | archive"),
  "created_at": z.iso.datetime(),
  "updated_at": z.iso.datetime(),
  "partial": z.boolean().describe("True when you see only some of its pages."),
  "page_count": i64(),
  "starred": z.boolean(),
  "watching": z.boolean(),
  "archived_at": z.iso.datetime().nullable().optional(),
  "created_by": z.union([
    DocsPersonRef,
    z.null(),
  ]).optional(),
  "home_page": z.union([
    DocsPageSummary,
    z.null(),
  ]).optional(),
  "home_page_id": z.uuid().nullable().optional(),
  "icon": z.string().nullable().optional(),
  "my_level": z.union([
    DocsLevel.describe("Your space-wide level; null when you see the space only through pages shared with you."),
    z.null(),
  ]).optional(),
  "owner": z.union([
    DocsPersonRef,
    z.null(),
  ]).optional(),
}).describe("A space as the caller sees it.") satisfies z.ZodType<Answer<spaces.Space>>);

export const DocsSpaceAccess = registry.register("DocsSpaceAccess", z.object({
  "grants": z.array(DocsGrant),
  "can_manage": z.boolean(),
  "etag": z.string().describe("Changes whenever the grants change; send it back as `if_match` or If-Match."),
  "my_level": z.union([
    DocsLevel.describe("Your space-wide level; null when you see the space only through pages shared with you."),
    z.null(),
  ]).optional(),
  "stored_pending": z.boolean().describe("Only on a change, only when true: live edits accepted before it were not stored within 5 s.").optional(),
}).describe("Who can open a space.") satisfies z.ZodType<Answer<access.SpaceAccessOut>>);

export const DocsSpaceDeleted = registry.register("DocsSpaceDeleted", z.object({
  "id": z.uuid(),
  "deleted_at": z.iso.datetime(),
}).describe("A deleted space.") satisfies z.ZodType<Answer<spaces.Deleted>>);

export const DocsSpacePage = registry.register("DocsSpacePage", z.object({
  "items": z.array(DocsSpace),
  "next_cursor": z.string().nullable().optional(),
}).describe("One page of spaces.") satisfies z.ZodType<Answer<spaces.SpacePage>>);

export const DocsStarred = registry.register("DocsStarred", z.object({
  "starred": z.boolean(),
}).describe("Whether the target is starred now.") satisfies z.ZodType<Answer<stars.Starred>>);

export const DocsStarredItem = registry.register("DocsStarredItem", z.object({
  "kind": z.string().describe("page | space"),
  "starred_at": z.iso.datetime(),
  "page": z.union([
    DocsPageSummary,
    z.null(),
  ]).optional(),
  "space": z.union([
    DocsSpace,
    z.null(),
  ]).optional(),
}).describe("One starred page or space.") satisfies z.ZodType<Answer<stars.StarredItem>>);

export const DocsStarredPage = registry.register("DocsStarredPage", z.object({
  "items": z.array(DocsStarredItem),
  "next_cursor": z.string().nullable().optional(),
}).describe("One page of stars.") satisfies z.ZodType<Answer<stars.StarredPage>>);

export const DocsTemplate = registry.register("DocsTemplate", z.object({
  "id": z.uuid(),
  "name": z.string(),
  "description": z.string(),
  "category": z.string(),
  "updated_at": z.iso.datetime(),
  "content": objectOrNull().optional(),
  "created_by": z.union([
    DocsPersonRef,
    z.null(),
  ]).optional(),
  "icon": z.string().nullable().optional(),
  "slug": z.string().nullable().optional(),
  "space": z.union([
    DocsSpaceRef.describe("Null for a global template."),
    z.null(),
  ]).optional(),
}).describe("A template; `content` only when one is read.") satisfies z.ZodType<Answer<templates.Template>>);

export const DocsTemplatePage = registry.register("DocsTemplatePage", z.object({
  "items": z.array(DocsTemplate),
  "next_cursor": z.string().nullable().optional(),
}).describe("One page of templates.") satisfies z.ZodType<Answer<templates.TemplatePage>>);

export const DocsTemplateWidens = registry.register("DocsTemplateWidens", z.object({
  "widens": z.boolean(),
}).describe("What a dry run found.") satisfies z.ZodType<Answer<templates.Widens>>);

export const DocsTrashItem = registry.register("DocsTrashItem", DocsPageSummary.and(z.object({
  "deleted_at": z.iso.datetime(),
  "descendants": i64().describe("Other pages of the group that you can view (they come back with it)."),
  "deleted_by": z.union([
    DocsPersonRef,
    z.null(),
  ]).optional(),
})).describe("A trash group's root page.") satisfies z.ZodType<Answer<trash.TrashItem>>);

export const DocsTrashPage = registry.register("DocsTrashPage", z.object({
  "items": z.array(DocsTrashItem),
  "next_cursor": z.string().nullable().optional(),
}).describe("One page of the trash.") satisfies z.ZodType<Answer<trash.TrashPage>>);

export const DocsTrashed = registry.register("DocsTrashed", z.object({
  "id": z.uuid(),
  "deleted_at": z.iso.datetime(),
  "trashed": i64().describe("Pages of the group that you can view (the page itself included)."),
}).describe("A page sent to the trash.") satisfies z.ZodType<Answer<trash.Trashed>>);

export const DocsTreeNode = registry.register("DocsTreeNode", z.object({
  "id": z.uuid(),
  "position": z.string(),
  "title": z.string(),
  "child_count": i64(),
  "restricted": z.boolean(),
  "detached": z.boolean().describe("Its real parent is hidden from you; it hangs under the nearest visible ancestor."),
  "status": z.string(),
  "icon": z.string().nullable().optional(),
  "parent_id": z.uuid().nullable().optional(),
}).describe("One page of the tree.") satisfies z.ZodType<Answer<tree.TreeNode>>);

export const DocsTreeSpace = registry.register("DocsTreeSpace", z.object({
  "id": z.uuid(),
  "key": z.string(),
  "name": z.string(),
  "home_page_id": z.uuid().nullable().optional(),
  "icon": z.string().nullable().optional(),
  "my_level": z.union([
    DocsLevel,
    z.null(),
  ]).optional(),
}).describe("The space a tree belongs to.") satisfies z.ZodType<Answer<tree.TreeSpace>>);

export const DocsTree = registry.register("DocsTree", z.object({
  "space": DocsTreeSpace,
  "tree_rev": i64().describe("A hash of the tree as you see it (0..2^53): equal values mean the same tree."),
  "items": z.array(DocsTreeNode).describe("Sorted by (`parent_id`, position)."),
  "truncated": z.boolean().describe("True when the space holds more than the cap and the rest was left out."),
  "next_cursor": z.string().nullable().describe("Always null: the tree comes whole.").optional(),
}).describe("A space's visible tree, whole.") satisfies z.ZodType<Answer<tree.Tree>>);

export const DocsUnfurlBatch = registry.register("DocsUnfurlBatch", z.object({
  "previews": z.record(z.string(), DocsLinkPreview).describe("Keyed by each URL exactly as sent; null means render a plain link").meta({ propertyNames: { type: "string" } }),
}) satisfies z.ZodType<Answer<unfurl.BatchOut>>);

export const DocsUnfurlSigned = registry.register("DocsUnfurlSigned", z.object({
  "urls": z.record(z.string(), z.string().nullable()).describe("Keyed by each URL exactly as sent; null means the URL policy refused it").meta({ propertyNames: { type: "string" } }),
}) satisfies z.ZodType<Answer<unfurl.SignOut>>);

export const DocsVisit = registry.register("DocsVisit", DocsPageSummary.and(z.object({
  "visited_at": z.iso.datetime(),
})).describe("A recent page: its summary plus when you last visited (or, with `edited=true`, edited) it.") satisfies z.ZodType<Answer<recent.Visit>>);

export const DocsVisitPage = registry.register("DocsVisitPage", z.object({
  "items": z.array(DocsVisit),
  "next_cursor": z.string().nullable().optional(),
}).describe("One page of recent pages.") satisfies z.ZodType<Answer<recent.VisitPage>>);

export const DocsWatchOut = registry.register("DocsWatchOut", z.object({
  "watching": z.boolean(),
}).describe("Whether you watch the target now.") satisfies z.ZodType<Answer<watch.WatchOut>>);

export const DocsWidens = registry.register("DocsWidens", z.object({
  "widens": z.boolean().describe("The copy would let more people read a copied page than that page does."),
}).describe("What a dry run found.") satisfies z.ZodType<Answer<copy.Widens>>);

export const Health = registry.register("Health", z.object({
  "unaudited_writes": u64().describe("Writes stored without their audit row (each also logged at error)"),
  "pending_completions": u64().describe("Writes answered 202 whose audit row still waits for the store"),
  "derive_failing_pages": u64().describe("Pages whose derived content failed to refresh at least once in a row"),
  "pool_timeouts": u64().describe("Database acquires that timed out"),
  "event_streams": u64().describe("Live event streams"),
  "process_started_at": i64().describe("When this server started (Unix seconds)"),
}).describe("The Docs health counters since this server started.") satisfies z.ZodType<Answer<health.Health>>);

export const LabelCount = registry.register("LabelCount", z.object({
  "name": z.string(),
  "count": i64().describe("Pages with the label that you can view, at most 100"),
  "count_capped": z.boolean().describe("More than 100 such pages (show \"100+\")"),
}) satisfies z.ZodType<Answer<labels.LabelCount>>);

export const LabelCounts = registry.register("LabelCounts", z.object({
  "items": z.array(LabelCount),
  "next_cursor": z.string().nullable().optional(),
}).describe("One page of [`LabelCount`]s.") satisfies z.ZodType<Answer<labels.LabelCounts>>);

export const LabelsOut = registry.register("LabelsOut", z.object({
  "labels": z.array(z.string()).describe("The page's labels, sorted"),
}) satisfies z.ZodType<Answer<labels.LabelsOut>>);

export const OpsWrote = registry.register("OpsWrote", z.object({
  "applied": usize(),
  "block_ids": z.array(z.string()).describe("Ids of the inserted top-level blocks, in order"),
  "stored": z.boolean().describe("false: applied and live but not stored yet (202); it is stored shortly, do not resend"),
  "content_rev": i64().nullable().describe("null while the write is not stored yet (202), or when its derive did not finish in time (it still lands)").optional(),
}).describe("What an ops batch did."));

export const PageRef = registry.register("PageRef", z.object({
  "id": z.uuid(),
  "title": z.string(),
  "space_key": z.string(),
  "status": z.string(),
  "edited_at": z.iso.datetime(),
  "icon": z.string().nullable().optional(),
  "parent_id": z.uuid().nullable().optional(),
}).describe("A page in a list: where it lives and when its content last changed.") satisfies z.ZodType<Answer<labels.PageRef>>);

export const PageRefs = registry.register("PageRefs", z.object({
  "items": z.array(PageRef),
  "next_cursor": z.string().nullable().optional(),
}).describe("One page of [`PageRef`]s.") satisfies z.ZodType<Answer<labels.PageRefs>>);

export const QuickHit = registry.register("QuickHit", z.object({
  "id": z.uuid(),
  "title": z.string(),
  "space_key": z.string(),
  "space_name": z.string(),
  "edited_at": z.iso.datetime(),
  "icon": z.string().nullable().optional(),
  "parent_title": z.string().nullable().describe("Null when the page is top level or its parent is hidden from you").optional(),
}) satisfies z.ZodType<Answer<quick.QuickHit>>);

export const Quick = registry.register("Quick", z.object({
  "items": z.array(QuickHit),
}) satisfies z.ZodType<Answer<quick.Quick>>);

export const Restored = registry.register("Restored", z.object({
  "version": i32().describe("The `restore` snapshot of the head taken before restoring; n for a no-op"),
  "stored": z.boolean().describe("false: applied and live but not stored yet (202); it is stored shortly, do not resend"),
  "content_rev": i64().nullable().describe("The page's `content_rev` after the restore.\nNull while the write is not stored yet (202), or when its derive missed its wait (it still lands)").optional(),
}).describe("What a restore did. A restore that changes nothing (the head already holds version n) is a 200 no-op with no\nsnapshot, no write and no audit row.") satisfies z.ZodType<Answer<restore.Restored>>);

export const SearchPage = registry.register("SearchPage", z.object({
  "id": z.uuid(),
  "title": z.string(),
  "space_key": z.string(),
  "space_name": z.string(),
  "status": z.string(),
  "edited_at": z.iso.datetime(),
  "icon": z.string().nullable().optional(),
  "parent_id": z.uuid().nullable().optional(),
}).describe("A page in search results.") satisfies z.ZodType<Answer<search.SearchPage>>);

export const Snippet = registry.register("Snippet", z.object({
  "text": z.string(),
  "highlights": z.array(z.array(u32())),
}).describe("Plain body text around the matches; `highlights` are `[start, end)` character offsets into `text`.") satisfies z.ZodType<Answer<search.Snippet>>);

export const SearchHit = registry.register("SearchHit", z.object({
  "page": SearchPage,
  "score": f64Num(),
  "title_highlights": z.array(z.array(u32())).describe("`[start, end)` character offsets into `page.title`"),
  "matched": z.string().describe("title or body"),
  "author": objectOrNull().describe("Who created the page; null when unknown").optional(),
  "snippet": z.union([
    Snippet.describe("Null when the body has no match"),
    z.null(),
  ]).optional(),
}) satisfies z.ZodType<Answer<search.SearchHit>>);

export const SearchResults = registry.register("SearchResults", z.object({
  "items": z.array(SearchHit),
  "partial": z.boolean(),
  "fuzzy": z.string().describe("How typos were matched: `trigram` (`pg_trgm`) or `ilike` (a plain title match, without `pg_trgm`)"),
  "semantic": z.boolean().describe("True when matches were also ranked by similar meaning (pgvector and an embeddings endpoint)"),
  "next_cursor": z.string().nullable().optional(),
}).describe("One page of results; `partial`: more pages matched than one search ranks, so only some were ranked.") satisfies z.ZodType<Answer<search.SearchResults>>);

export const StateOut = registry.register("StateOut", z.object({
  "update": z.string().describe("Base64 (standard) lib0 v1 update with what you lack"),
}) satisfies z.ZodType<Answer<contentRoutes.StateOut>>);

export const Version = registry.register("Version", z.object({
  "number": i32(),
  "kind": z.string().describe("auto | named | restore | import | agent"),
  "title": z.string().describe("The page title when the snapshot was taken"),
  "via_agent": z.boolean(),
  "content_rev": i64().describe("The page's `content_rev` when the snapshot was taken"),
  "created_at": z.iso.datetime(),
  "author": objectOrNull().describe("Who took it; null when unknown").optional(),
  "label": z.string().nullable().optional(),
  "restored_from": i32().nullable().optional(),
}).describe("One immutable snapshot of a page.") satisfies z.ZodType<Answer<versions.Version>>);

export const VersionDoc = registry.register("VersionDoc", Version.and(z.object({
  "format": ReadFormat,
  "content": object().describe("`ProseMirror` doc JSON (format json), else a string"),
})).describe("A version with its content in the requested format.") satisfies z.ZodType<Answer<versions.VersionDoc>>);

export const Versions = registry.register("Versions", z.object({
  "items": z.array(Version),
  "next_cursor": z.string().nullable().optional(),
}) satisfies z.ZodType<Answer<versions.Versions>>);

export const Wire = registry.register("Wire", z.union([
  z.object({
    "space_id": z.uuid(),
    "space_key": z.string(),
    "op": z.string(),
    "tree_rev": i64(),
    "type": z.enum(["tree"]),
    "page_id": z.uuid().nullable().optional(),
  }),
  z.object({
    "page_id": z.uuid(),
    "space_id": z.uuid(),
    "op": z.string(),
    "type": z.enum(["page"]),
    "content_rev": i64().nullable().optional(),
  }),
  z.object({
    "page_id": z.uuid(),
    "comment_id": z.uuid(),
    "thread_id": z.uuid(),
    "op": z.string(),
    "type": z.enum(["comment"]),
  }),
  z.object({
    "unread_count": i64(),
    "type": z.enum(["notification"]),
    "notification_id": z.uuid().nullable().optional(),
  }),
  z.object({
    "space_id": z.uuid(),
    "space_key": z.string(),
    "op": z.string(),
    "type": z.enum(["space"]),
  }),
  z.object({
    "type": z.enum(["access"]),
    "my_level": z.union([
      DocsLevel,
      z.null(),
    ]).optional(),
    "page_id": z.uuid().nullable().optional(),
    "space_id": z.uuid().nullable().optional(),
  }).describe("Your level on a page or space you were told about changed (`null` = lost)."),
]).describe("One `docs` frame's data; a notification never names its person.") satisfies z.ZodType<Answer<events.Wire>>);
