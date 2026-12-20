import { describe, expect, test } from "bun:test";
import type { z } from "zod";

import { deserializeJsonText, deserializeQuery, SerdeError, setupAuthenticator } from "../../core/index.ts";
import { moduleApp, testState } from "../../core/testing.ts";
import * as access from "./access.ts";
import { ContentInSchema, OpsInSchema } from "./content.ts";
import { CopyInSchema } from "./copy.ts";
import { GrantIn } from "./db/schemas.ts";
import { spec } from "./index.ts";
import { LevelSchema } from "./level.ts";
import { AskInSchema, GrantInSchema as AccessGrantInSchema } from "./m3/access_requests/index.ts";
import { CONTENT_QUERY } from "./m3/attachments/query.ts";
import { KIND, NewCommentSchema } from "./m3/comments/index.ts";
import { SCALARS } from "./m3/search/params.ts";
import { MoveInSchema } from "./moves.ts";
import { NewPageSchema, PagePatchSchema } from "./pages.ts";
import { zNewSpace, zSpacePatch } from "./spaces.ts";
import { NewTemplateSchema, TemplatePatchSchema } from "./templates.ts";
import { RestoreInSchema } from "./trash.ts";
import { VERSION_QUERY } from "./versions/query.ts";

interface Operation {
  operationId?: string;
  tags?: string[];
  description?: string;
  parameters?: { name: string; $ref?: string }[];
  "x-omz-destructive"?: boolean;
}

type PathItem = Partial<Record<"get" | "put" | "post" | "delete" | "patch", Operation>>;

const PATHS = [
  "/api/v1/docs/spaces",
  "/api/v1/docs/principals",
  "/api/v1/docs/me",
  "/api/v1/docs/starred",
  "/api/v1/docs/recent",
  "/api/v1/docs/templates",
];

const OPS = [
  "docs.me_get",
  "docs.spaces_list",
  "docs.space_create",
  "docs.space_get",
  "docs.space_update",
  "docs.space_delete",
  "docs.space_restore",
  "docs.page_list",
  "docs.space_star",
  "docs.space_unstar",
  "docs.favorite_add",
  "docs.favorite_remove",
  "docs.favorites_list",
  "docs.recent_list",
  "docs.page_get",
  "docs.page_children",
  "docs.page_descendants",
  "docs.page_ancestors",
  "docs.page_create",
  "docs.page_update",
  "docs.page_move",
  "docs.page_copy",
  "docs.page_trash",
  "docs.trash_restore",
  "docs.trash_purge",
  "docs.trash_list",
  "docs.templates_list",
  "docs.template_create",
  "docs.template_get",
  "docs.template_update",
  "docs.template_delete",
  "docs.template_use",
  "docs.principals_list",
  "docs.space_access_get",
  "docs.space_access_update",
  "docs.page_access_get",
  "docs.page_access_update",
  "docs.resolve",
  "docs.page_labels_set",
  "docs.comments_list",
  "docs.comment_create",
  "docs.comment_resolve",
  "docs.page_content_put",
  "docs.page_ops",
  "docs.page_state",
  "docs.revision_restore",
];

const PINNED_DESTRUCTIVE = [
  "docs.space_delete",
  "docs.trash_purge",
  "docs.page_labels_set",
  "docs.page_access_update",
  "docs.space_access_update",
  "docs.page_content_put",
  "docs.page_ops",
  "docs.revision_restore",
];

function paths(): Record<string, PathItem> {
  return (spec().openapi() as unknown as { paths: Record<string, PathItem> }).paths;
}

describe("docs module", () => {
  test("the document lists the v1 routes and the picker", () => {
    const doc = paths();
    for (const path of PATHS) {
      expect(Object.hasOwn(doc, path), path).toBe(true);
    }
  });

  test("every core operation is documented and tagged", () => {
    const found = new Map<string, Operation>();
    for (const item of Object.values(paths())) {
      for (const method of ["get", "put", "post", "delete", "patch"] as const) {
        const op = item[method];
        if (op?.operationId !== undefined) {
          found.set(op.operationId, op);
        }
      }
    }
    for (const id of OPS) {
      const op = found.get(id);
      expect(op, `${id} missing`).toBeDefined();
      expect(op?.tags, id).toEqual(["docs"]);
      const description = op?.description ?? "";
      expect(description.length >= 80, `${id}: ${description}`).toBe(true);
      const destructive = op?.["x-omz-destructive"] !== undefined;
      expect(destructive, id).toBe(PINNED_DESTRUCTIVE.includes(id));
    }
    const params = (id: string): string[] =>
      (found.get(id)?.parameters ?? []).filter((p) => p.$ref === undefined).map((p) => p.name);
    expect(params("docs.page_get")).toContain("format");
    expect(params("docs.templates_list")).toContain("cursor");
    expect(params("docs.space_delete")).toContain("confirm");
    const expected: [string, string[]][] = [
      ["docs.principals_list", ["q", "kinds", "limit", "cursor"]],
      ["docs.quick_find", ["q", "space", "limit"]],
      ["docs.resolve", ["url"]],
      ["docs.page_access_get", ["id"]],
      ["docs.space_access_update", ["key"]],
    ];
    for (const [id, names] of expected) {
      const listed = params(id);
      for (const name of names) {
        expect(listed, `${id}: ${name} in ${listed.join(",")}`).toContain(name);
      }
    }
  });

  test("a raw put on a page answers 405 with the new op", async () => {
    const state = testState([spec()], { authenticator: setupAuthenticator });
    const router = moduleApp(state);
    const response = await router.request("/api/v1/docs/pages/00000000-0000-7000-8000-000000000000", {
      method: "PUT",
    });
    expect(response.status).toBe(405);
  });

  test("the router serves the v1 routes and the picker", async () => {
    const state = testState([spec()], { authenticator: setupAuthenticator });
    const app = moduleApp(state);
    for (const path of PATHS) {
      const response = await app.request(path);
      expect(response.status, path).not.toBe(404);
    }
  });
});

/** What serde made of `run()`: the value as JSON, or `error <kind>` when serde refuses it. */
function outcome(run: () => unknown): string {
  try {
    return JSON.stringify(run());
  } catch (error) {
    if (error instanceof SerdeError) return `error ${error.kind}`;
    throw error;
  }
}

/** The serde meta a schema carries (core's `serde(…)`), or `{}`. */
function serdeMeta(schema: z.ZodType): Record<string, unknown> {
  return ((schema.meta() as { serde?: Record<string, unknown> } | undefined)?.serde ?? {}) as Record<string, unknown>;
}

// The document registers the routes' own request schemas and documents copies of them.
// Generating it changes nothing serde does with them.
// A missing `#[serde(default)]` field defaults. A `null` on an `Option` is `None`, or a double option's explicit null.
// Unknown fields and variants are refused.
describe("the documented request schemas deserialize as before", () => {
  spec().openapi();

  const bodies: [string, z.ZodType, string, string][] = [
    ["NewPage", NewPageSchema, '{"space_key":"K"}', '{"space_key":"K","format":"json"}'],
    [
      "NewPage",
      NewPageSchema,
      '{"space_key":"K","title":null,"parent_id":null,"content":null}',
      '{"space_key":"K","format":"json"}',
    ],
    [
      "NewPage",
      NewPageSchema,
      '{"space_key":"K","format":"md"}',
      "error data",
    ],
    ["NewPage", NewPageSchema, '{"space_key":"K","format":null}', "error syntax"],
    [
      "NewPage",
      NewPageSchema,
      '{"space_key":"K","x":1}',
      "error data",
    ],
    [
      "PagePatch",
      PagePatchSchema,
      '{"icon":null,"owner_id":"0190A0B00000700080000000000000AA"}',
      '{"owner_id":"0190a0b0-0000-7000-8000-0000000000aa"}',
    ],
    [
      "CopyIn",
      CopyInSchema,
      "{}",
      '{"include_children":false,"include_attachments":true,"include_labels":true,"widen":false,"dry_run":false}',
    ],
    [
      "CopyIn",
      CopyInSchema,
      '{"parent_id":null,"title":null}',
      '{"parent_id":null,"include_children":false,"include_attachments":true,"include_labels":true,"widen":false,' +
        '"dry_run":false}',
    ],
    ["CopyIn", CopyInSchema, '{"widen":null}', "error data"],
    ["MoveIn", MoveInSchema, "{}", '{"inherit":false}'],
    [
      "NewSpace",
      zNewSpace,
      "{}",
      '{"id":null,"key":null,"name":"","description":"","icon":null,"kind":null,"grants":null}',
    ],
    ["NewSpace", zNewSpace, '{"name":null}', "error data"],
    [
      "SpacePatch",
      zSpacePatch,
      '{"archived":null,"icon":""}',
      '{"name":null,"description":null,"icon":"","home_page_id":null,"archived":null}',
    ],
    [
      "ContentIn",
      ContentInSchema,
      '{"content":{"type":"doc"}}',
      '{"format":"json","content":{"type":"doc"},"base_rev":null,"overwrite":false,"version_label":null}',
    ],
    [
      "ContentIn",
      ContentInSchema,
      '{"content":"x","base_rev":null,"version_label":null}',
      '{"format":"json","content":"x","base_rev":null,"overwrite":false,"version_label":null}',
    ],
    ["ContentIn", ContentInSchema, '{"format":"markdown"}', "error data"],
    ["OpsIn", OpsInSchema, '{"ops":[],"base_rev":null}', '{"ops":[],"base_rev":null}'],
    [
      "NewComment",
      NewCommentSchema,
      '{"body":"hi","kind":null,"anchor":null}',
      '{"id":null,"kind":null,"body":"hi","parent_id":null,"anchor":null}',
    ],
    ["NewComment", NewCommentSchema, '{"kind":"page"}', "error data"],
    ["AskIn", AskInSchema, '{"level":"view"}', '{"level":"view","message":""}'],
    [
      "AskIn",
      AskInSchema,
      '{"level":"view","message":null}',
      "error data",
    ],
    ["GrantIn", AccessGrantInSchema, '{"level":null}', '{"level":null}'],
    ["RestoreIn", RestoreInSchema, '{"inherit":null}', '{"inherit":null}'],
    ["NewTemplate", NewTemplateSchema, '{"name":"n","content":null,"widen":null}', '{"name":"n"}'],
    ["TemplatePatch", TemplatePatchSchema, '{"content":null}', "{}"],
    [
      "SpaceAccessIn",
      access.SpaceAccessIn,
      '{"grants":[{"principal":"everyone","level":"view"}],"force":null}',
      '{"grants":[{"principal":"everyone","level":"view"}]}',
    ],
    [
      "SpaceAccessIn",
      access.SpaceAccessIn,
      '{"grants":[{"principal":"everyone","level":"owner"}]}',
      "error data",
    ],
  ];
  for (const [name, schema, body, want] of bodies) {
    test(`${name} ${body}`, () => {
      expect(outcome(() => deserializeJsonText(body, schema))).toBe(want);
    });
  }

  const queries: [string, z.ZodType, string, string][] = [
    ["VersionQuery", VERSION_QUERY, "format=text&block_ids=false", '{"format":"text","block_ids":false}'],
    [
      "VersionQuery",
      VERSION_QUERY,
      "format=pdf",
      "error data",
    ],
    ["ContentQuery", CONTENT_QUERY, "", '{"download":false}'],
    ["Scalars", SCALARS, "", '{"q":"","in":"all"}'],
    ["Scalars", SCALARS, "in=title&limit=x", "error data"],
  ];
  for (const [name, schema, query, want] of queries) {
    test(`${name} ?${query}`, () => {
      expect(outcome(() => deserializeQuery(query, schema))).toBe(want);
    });
  }

  test("the routes' schemas keep their serde meta", () => {
    const named: [z.ZodType, string][] = [
      [NewPageSchema, "NewPage"],
      [PagePatchSchema, "PagePatch"],
      [CopyInSchema, "CopyIn"],
      [MoveInSchema, "MoveIn"],
      [GrantIn, "GrantIn"],
      [LevelSchema, "Level"],
      [KIND, "CommentKind"],
      [AskInSchema, "AskIn"],
      [access.SpaceAccessIn, "SpaceAccessIn"],
      [access.PageAccessIn, "PageAccessIn"],
      [NewTemplateSchema, "NewTemplate"],
      [TemplatePatchSchema, "TemplatePatch"],
    ];
    for (const [schema, name] of named) {
      expect(serdeMeta(schema).name, name).toBe(name);
    }
    // A field's own meta: the copy's `parent_id` double option tells a missing field from null.
    const parentId = (CopyInSchema as unknown as z.ZodObject).shape.parent_id as z.ZodType;
    expect(serdeMeta(parentId).doubleOption).toBe(true);
  });
});
