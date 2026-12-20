/**
 * Docs request bodies and query strings. Most schemas are imported from the route files and use the route descriptions.
 * `ListQuery`, repeated search keys, and multipart upload are defined here because routes do not read them through zod.
 */
import { z } from "zod";

import { string, u32 } from "../../../core/index.ts";
import * as access from "../access.ts";
import { ContentInSchema, OpsInSchema } from "../content.ts";
import { StateQuerySchema } from "../content_routes.ts";
import { CopyInSchema } from "../copy.ts";
import { GrantIn } from "../db/schemas.ts";
import { LevelSchema } from "../level.ts";
import { AskInSchema, GrantInSchema as AccessGrantInSchema } from "../m3/access_requests/index.ts";
import { CONTENT_QUERY } from "../m3/attachments/query.ts";
import { CommentPatchSchema, KIND, NewCommentSchema } from "../m3/comments/index.ts";
import { EXPORT_QUERY } from "../m3/export/query.ts";
import { LABEL_IN, LABELS_IN } from "../m3/labels/index.ts";
import { LABEL_FILTER, PAGED } from "../m3/labels/query.ts";
import { ReactionInSchema } from "../m3/reactions.ts";
import { QUICK_QUERY, SCALARS } from "../m3/search/params.ts";
import { MoveInSchema } from "../moves.ts";
import { DepthQuerySchema } from "../page_reads.ts";
import { FormatSchema, NewPageSchema, PagePatchSchema, PageQuerySchema } from "../pages.ts";
import { PrincipalQuerySchema } from "../principals.ts";
import { RecentFilter } from "../recent.ts";
import { ResolveQueryParams } from "../resolve.ts";
import { Confirm, SpaceFilter, zNewSpace, zSpacePatch } from "../spaces.ts";
import { NewTemplateSchema, TemplateFilterSchema, TemplatePatchSchema, UseTemplateSchema } from "../templates.ts";
import { RestoreInSchema, TrashFilterSchema } from "../trash.ts";
import { TreeQuery } from "../tree.ts";
import { IMAGE_QUERY, URLS_IN } from "../unfurl/index.ts";
import { UNFURL_QUERY } from "../unfurl/query.ts";
import { NamedInSchema } from "../versions.ts";
import { DIFF_QUERY, VERSION_QUERY, VERSIONS_QUERY } from "../versions/query.ts";
import { component, documented, documentedQuery, fieldType, object, objectOrNull, query, queryFirst, registry } from "./registry.ts";

// Enum schemas for request and response bodies.

export const DocsLevel = component("DocsLevel", LevelSchema, "view < comment < edit < admin, stored as 1 to 4.");
export const DocsContentFormat = component("DocsContentFormat", FormatSchema, "How `content` is written.");
/** `content::Format`; the export query's `Format` shares its name, and utoipa kept this one. */
export const Format = component("Format", fieldType(ContentInSchema, "format"));
export const DocsCommentKind = component("DocsCommentKind", KIND);
export const DocsReactionTarget = component("DocsReactionTarget", fieldType(ReactionInSchema, "target_kind"));
export const ReadFormat = component("ReadFormat", fieldType(VERSION_QUERY, "format"));
export const In = component(
  "In",
  fieldType(SCALARS, "in"),
  "Where the words must match: anywhere (default), the title only, or the body only.",
);

// Bodies.

export const DocsGrantIn = component(
  "DocsGrantIn",
  GrantIn,
  documented(GrantIn, {
    description: "A grant as a client sends it.",
    fields: { principal: "everyone | person:<uuid> | department:<uuid> | team:<uuid> | group:<uuid> | role:<name>" },
  }),
);

export const DocsNewSpace = registry.register(
  "DocsNewSpace",
  documented(zNewSpace, {
    description: "A new space.",
    fields: {
      id: "A client-minted `UUIDv7` (optional).",
      key: "Team spaces: 2-16 characters, ^[A-Z][A-Z0-9]{1,15}$ (ignored for kind personal).",
      kind: "team (default) | personal (answers your personal space)",
      grants: "The initial access list; default everyone view, you admin, your department edit.",
    },
  }),
);

export const DocsSpacePatch = registry.register(
  "DocsSpacePatch",
  documented(zSpacePatch, {
    description: "Space settings to change; absent fields stay.",
    fields: { icon: "An empty string clears it." },
  }),
);

export const DocsSpaceAccessIn = registry.register(
  "DocsSpaceAccessIn",
  documented(access.SpaceAccessIn, {
    description: "A space's whole new access list.",
    fields: {
      grants: "Replaces the whole list.",
      force: "Server admins: allow leaving yourself out.",
      if_match: "The `etag` you read; 409 `docs_access_stale` if the grants changed since (wins over If-Match).",
    },
  }),
);

export const DocsPageAccessIn = registry.register(
  "DocsPageAccessIn",
  documented(access.PageAccessIn, {
    description: "A page's new access.",
    fields: {
      restricted: "true: the page gets its own list (`grants`); false: it inherits again.",
      force: "Accepted for the space form's sake; on a page, space and server admins always keep admin.",
      if_match: "The `etag` you read; 409 `docs_access_stale` if access changed since (wins over If-Match).",
    },
  }),
);

export const DocsNewPage = registry.register(
  "DocsNewPage",
  documented(NewPageSchema, {
    description: "A new page.",
    fields: {
      id: "A client-minted `UUIDv7` (optional).",
      parent_id: "Null or absent: the top of the space.",
      width: "narrow (default) | wide | full",
      template_id: "Start from this template (its content; `content` is then ignored).",
      content: objectOrNull(),
    },
  }),
);

export const DocsPagePatch = registry.register(
  "DocsPagePatch",
  documented(PagePatchSchema, {
    description: "Page metadata to change; absent fields stay.",
    fields: {
      icon: "An empty string clears it.",
      width: "narrow | wide | full",
      verified: "true marks the page verified by you now; false clears it.",
      owner_id: "Page admins: the person who owns the page.",
      status: "current | archived",
    },
  }),
);

export const DocsMoveIn = registry.register(
  "DocsMoveIn",
  documented(MoveInSchema, {
    description: "A page's request to move.",
    fields: {
      space_key: "Destination space (default: the page's).",
      parent_id: "The new parent; null or absent = the top of the space.",
      inherit:
        "Page admins: take the new place's access even when it is wider (default: former grants are pinned).",
    },
  }),
);

export const DocsCopyIn = registry.register(
  "DocsCopyIn",
  documented(CopyInSchema, {
    description: "A copy request.",
    fields: {
      space_key: "Destination space (default: the source's).",
      parent_id: "Destination parent; null = the top level. Absent with no `space_key`: right after the source.",
      title: 'Default "Copy of <title>".',
      include_children: "Copy the pages under it that you can view (default false).",
      include_attachments: "Default true.",
      include_labels: "Default true.",
      widen: "Copy even though more people could read it than a copied page (needs admin on those pages).",
      dry_run: 'Run every check except widen and answer 200 {"widens"} without writing.',
    },
  }),
);

export const DocsRestoreIn = registry.register(
  "DocsRestoreIn",
  documented(RestoreInSchema, {
    description: "Options of a restore.",
    fields: { inherit: "Page admins: take the landing place's access even when it is wider." },
  }),
);

export const DocsNewTemplate = registry.register(
  "DocsNewTemplate",
  documented(NewTemplateSchema, {
    description: "A new template: content as JSON, Markdown, or copied from a page.",
    fields: {
      space_key: "The space it belongs to; absent = a global template (server admins).",
      content: objectOrNull(),
      from_page_id: "Take the content of this page (edit on it).",
      widen: "Save it even though more people could read the page's text (admin on the page).",
      dry_run: 'Check only: answers 200 {"widens"} without writing.',
    },
  }),
);

export const DocsTemplatePatch = registry.register(
  "DocsTemplatePatch",
  documented(TemplatePatchSchema, {
    description: "Template fields to change; absent fields stay.",
    fields: { icon: "An empty string clears it.", content: objectOrNull() },
  }),
);

export const DocsUseTemplate = registry.register(
  "DocsUseTemplate",
  documented(UseTemplateSchema, { description: "Where a page made from a template goes." }),
);

export const ContentIn = registry.register(
  "ContentIn",
  documented(ContentInSchema, {
    fields: {
      format: "json (default), markdown or html",
      content: object().describe("`ProseMirror` doc JSON (format json) or a markdown or HTML string"),
      base_rev:
        "The `content_rev` you read; required on a page with content unless `overwrite` (409 `docs_stale_rev` if moved)",
      overwrite: "A deliberate blind replace in place of `base_rev`",
      version_label: "Label for the snapshot taken before the write",
    },
  }),
);

export const OpsIn = registry.register(
  "OpsIn",
  documented(OpsInSchema, {
    fields: {
      ops: z.array(object()).describe("Block ops, applied all or none"),
      base_rev: "Checked only when sent: 409 `docs_stale_rev` when the page moved past it",
    },
  }),
);

export const NamedIn = registry.register(
  "NamedIn",
  documented(NamedInSchema, { fields: { label: "1 to 200 characters after trimming" } }),
);

export const LabelsIn = registry.register(
  "LabelsIn",
  documented(LABELS_IN, {
    fields: {
      labels:
        "The page's new labels (replaces them); trimmed, lower-cased, `^[^\\s,]{1,64}$`, at most 100",
    },
  }),
);

export const LabelIn = registry.register("LabelIn", documented(LABEL_IN));

export const DocsNewComment = registry.register(
  "DocsNewComment",
  documented(NewCommentSchema, {
    description: "A new comment, thread root or reply.",
    fields: {
      id: "Client-chosen id; one already used is 409 `docs_id_taken`.",
      kind:
        "page | inline on a new thread (inline when it has an anchor, page otherwise); a reply takes its thread's kind.",
      body: object().describe(
        "Markdown text with `@[Name](person:<uuid>)` mentions, or a `ProseMirror` doc in the comment subset.",
      ),
      parent_id: "Reply to this comment of the same page.",
      anchor: objectOrNull().describe(
        "Required on inline thread roots: `{start, end, quote, blockId?, offset?}`; replies store none.",
      ),
    },
  }),
);

export const DocsCommentPatch = registry.register(
  "DocsCommentPatch",
  documented(CommentPatchSchema, { description: "A new body for your own comment.", fields: { body: object() } }),
);

export const DocsReactionIn = registry.register(
  "DocsReactionIn",
  documented(ReactionInSchema, { fields: { emoji: "1-64 characters, no whitespace or control characters." } }),
);

export const DocsAccessRequestIn = registry.register(
  "DocsAccessRequestIn",
  documented(AskInSchema, {
    description: "What you ask for on a page.",
    fields: { level: "view | comment | edit", message: "Why you need it, at most 1000 characters." },
  }),
);

export const DocsAccessGrantIn = registry.register(
  "DocsAccessGrantIn",
  documented(AccessGrantInSchema, {
    description: "How an admin grants a request.",
    fields: { level: "The level to give (view, comment or edit); the requested one when absent." },
  }),
);

export const DocsUnfurlUrls = registry.register(
  "DocsUnfurlUrls",
  documented(URLS_IN, { description: "Links to preview or sign.", fields: { urls: "At most 100 entries" } }),
);

/** The multipart upload, which the route reads part by part (no zod schema). */
export const UploadForm = registry.register(
  "UploadForm",
  z
    .object({
      file: z.string().openapi({
        format: "binary",
        description:
          "The file, at most 64 MiB; its part's filename and Content-Type are kept (types a browser could run are not)",
      }),
    })
    .describe("`multipart/form-data` with one `file` part."),
);

// Query strings.

/** Core's `ListQuery` (read by hand, not through zod), as omz-core documented it. */
export const ListQuery = z.object({
  limit: u32().nullish().describe("Page size, 1 to 200 (default 50)."),
  cursor: string().nullish().describe("The `next_cursor` of the previous answer."),
});

/** docs' `Paged`: `limit` and the previous page's `next_cursor`. */
export const Paged = documentedQuery(PAGED, {
  fields: { limit: "1 to 200, default 50", cursor: "`next_cursor` of the previous page" },
});

export const LabelsQuery = query(Paged, documentedQuery(LABEL_FILTER, { fields: { q: "Name prefix" } }));

export const ContentQuery = documentedQuery(CONTENT_QUERY, {
  fields: { download: "true: always `Content-Disposition: attachment`" },
});

export const ExportQuery = documentedQuery(EXPORT_QUERY, {
  fields: {
    // utoipa wrote the export `Format` as a `$ref` to the component of that name, which is `content::Format`.
    format: Format.optional().meta({
      param: {
        description:
          "markdown (default), html, print (standalone print-ready HTML) or zip (the subtree as markdown files)",
      },
    }),
    children:
      "true: the page and its visible descendants as a `.zip` of files in `format` (at most 500 pages)",
  },
});

export const StateQuery = documentedQuery(StateQuerySchema, {
  fields: { sv: "Base64 (standard) lib0 v1 state vector of what you have; omit for the whole document" },
});

export const VersionsQuery = documentedQuery(VERSIONS_QUERY, {
  fields: { limit: "1 to 200, default 50", cursor: "`next_cursor` of the previous page" },
});

export const VersionQuery = documentedQuery(VERSION_QUERY, {
  fields: {
    format: "json (default), markdown, html or text",
    block_ids: "format=markdown: `<!-- b:ID -->` before every block (default true)",
  },
});

export const DiffQuery = documentedQuery(DIFF_QUERY, {
  fields: { against: "A version number, or `head` (default: the current content)" },
});

export const PrincipalQuery = documentedQuery(PrincipalQuerySchema, {
  fields: {
    q: "Contains, in a name, an email or a role (prefix matches first); blank lists the first ones.",
    kinds:
      "Comma-separated: person, department, team, group, role (default all but role); everyone matches whenever\n`q` does.",
    limit: "1 to 200, default 50.",
    cursor: "The `next_cursor` of the previous page.",
  },
});

export const RecentQuery = query(
  ListQuery,
  documentedQuery(RecentFilter, {
    fields: {
      space: "Only pages of this space (its key).",
      edited: "true = only pages you edited, by edit time.",
    },
  }),
);

export const ResolveQuery = documentedQuery(ResolveQueryParams, {
  fields: { url: "The link (at most 8192 characters)." },
});

/** The search query: core's serde reads the scalars; `space` and `label` repeat and are split off by hand. */
export const SearchQuery = (() => {
  const scalars = documentedQuery(SCALARS, {
    fields: {
      q: 'Websearch syntax: `"exact phrase"`, `-not`, `or` (1 to 500 characters)',
      author:
        "Who created the page: a person id, or an email (any case); unknown and inactive people match nothing",
      updated_after: "Only pages whose content changed after this time",
      in: fieldType(SCALARS, "in")
        .describe("Where the words must match: anywhere (default), the title only, or the body only.")
        .optional()
        .meta({ param: { description: "all (default), title or body" } }),
      semantic:
        "Also rank matches by similar meaning (default true; needs pgvector and an embeddings endpoint)",
      limit: "1 to 200, default 50",
      cursor: "`next_cursor` of the previous page",
    },
  }).shape;
  const { q, ...rest } = scalars;
  return z.object({
    q,
    space: z.array(z.string()).optional().describe("Space key; repeat for several spaces"),
    label: z.array(z.string()).optional().describe("Label; repeat to match pages with any of them"),
    ...rest,
  });
})();

export const QuickQuery = documentedQuery(QUICK_QUERY, {
  fields: {
    q: "Part of the title (typos tolerated with `pg_trgm`); blank lists the latest edited pages",
    space: "Only pages of this space (key)",
    limit: "1 to 20, default 10",
  },
});

export const SpacesQuery = query(
  ListQuery,
  documentedQuery(SpaceFilter, {
    fields: { q: "Matches the name anywhere or the key as a prefix.", kind: "team | personal | archive" },
  }),
);

export const TemplatesQuery = query(
  ListQuery,
  documentedQuery(TemplateFilterSchema, { fields: { space: "Also list this space's templates (its key)." } }),
);

export const TrashQuery = query(
  ListQuery,
  documentedQuery(TrashFilterSchema, { fields: { space: "Space key (required unless you are a server admin)." } }),
);

export const UnfurlQuery = documentedQuery(UNFURL_QUERY, { fields: { url: "The link (at most 8192 characters)" } });

export const ImageQuery = documentedQuery(IMAGE_QUERY, {
  fields: { u: "The image URL exactly as signed", sig: "Its signature" },
});

// The query strings utoipa listed before the path parameter.

export const PageQueryParams = queryFirst(PageQuerySchema, {
  format: { description: "json (default) | markdown | html | text | none", schema: { type: "string" } },
  visit: { description: "false = do not record a visit.", schema: { type: "boolean" } },
  block: { description: "Only this block (a heading: its whole section).", schema: { type: "string" } },
});

export const ChildrenParams = queryFirst(ListQuery, {
  limit: { description: "Page size, 1 to 200 (default 50).", schema: { type: "integer", format: "int32", minimum: 0 } },
  cursor: { description: "The `next_cursor` of the previous answer.", schema: { type: "string" } },
});

export const DepthParams = queryFirst(DepthQuerySchema, {
  depth: { description: "Levels below the page, 1 to 5 (default 1).", schema: { type: "integer", format: "int32" } },
});

export const ConfirmParams = queryFirst(Confirm, {
  confirm: { description: "Must equal the space key.", schema: { type: "string" } },
});

export const TreeParams = queryFirst(TreeQuery, {
  include: { description: "`archived` also lists archived pages.", schema: { type: "string" } },
});
