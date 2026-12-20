//! The module's OpenAPI fragment matches the Rust module's `utoipa` document and is declared with zod.
//! The request body uses `LayoutSchema` from `layout.ts`, which the handlers also validate.
//! Answers are interfaces in `handlers.ts` with zod schemas used only for the document.

import { z } from "zod";

import { moduleOpenApi, type OpenApi, OpenApiRegistry } from "../../core/index.ts";
import type { Effective as EffectiveAnswer, SavedSidebar as SavedSidebarAnswer } from "./handlers.ts";
import { LayoutSchema, type Source as SourceValue } from "./layout.ts";

const registry = new OpenApiRegistry();

const Source = registry.register(
  "Source",
  z
    .enum(["personal", "default", "built_in"])
    .describe("Where the layout the caller sees comes from.") satisfies z.ZodType<SourceValue>,
);

const Effective = registry.register(
  "Effective",
  z
    .object({
      source: Source,
      pinned: z.array(z.string()).describe("Modules at the top, in order. Modules that are turned off are left out."),
      more: z
        .array(z.string())
        .describe("Modules under More, in order. The app puts any other module it shows under More, after these."),
    })
    .describe("The layout that applies to the caller and where it comes from.") satisfies z.ZodType<EffectiveAnswer>,
);

/**
 * `LayoutSchema` as it validates, with the doc comments of `Layout`. utoipa wrote no `default` for `more`
 * (serde's field default), so the document's copy declares it optional instead of `.default([])`.
 */
const Layout = registry.register(
  "Layout",
  LayoutSchema.extend({
    pinned: LayoutSchema.shape.pinned.describe(
      'Module ids shown at the top of the sidebar and in the phone\'s tab bar, such as `["tasks", "chat"]`.',
    ),
    more: z.array(z.string()).optional().describe("Module ids under More, in order."),
  }).describe(
    "Which modules sit at the top of the sidebar and which wait under More, each list in order.\n" +
      "A module named in neither list goes under More, after the ones listed.",
  ),
);

const SavedSidebar = registry.register(
  "SavedSidebar",
  z
    .object({
      saved: z
        .boolean()
        .describe(
          "Whether this layout was saved; `false` gives the built-in default, or an empty personal layout.",
        ),
      pinned: z.array(z.string()),
      more: z.array(z.string()),
      updated_at: z.iso.datetime().nullable().optional(),
    })
    // utoipa left `updated_at` (an `Option`) out of `required`; the answer always carries it, maybe null.
    .describe("A saved layout, or what applies while none is saved.") satisfies z.ZodType<
    Omit<SavedSidebarAnswer, "updated_at"> & Partial<Pick<SavedSidebarAnswer, "updated_at">>
  >,
);

const layoutBody = { content: { "application/json": { schema: Layout } }, required: true };

registry.registerPath({
  method: "get",
  path: "/api/v1/ui/sidebar",
  tags: ["ui"],
  summary:
    "Show the sidebar layout that applies to you, and whether it is your own, the server default or the built-in one",
  description:
    "Your own layout wins; a module it leaves out takes its place from the server default, and a module neither names goes under More. The app shows only the modules you may open.",
  operationId: "ui.sidebar_get",
  responses: {
    "200": { description: "Your sidebar", content: { "application/json": { schema: Effective } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/ui/sidebar/default",
  tags: ["ui"],
  summary: "Show the server's default sidebar layout",
  operationId: "ui.sidebar_default_get",
  responses: {
    "200": {
      description: "The default; unsaved, it is Tasks, Chat and Docs pinned",
      content: { "application/json": { schema: SavedSidebar } },
    },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/ui/sidebar/default",
  tags: ["ui"],
  summary: "Set the server's default sidebar layout; admins only",
  description: "Applies to everyone without a layout of their own, and to the modules a personal layout leaves out.",
  operationId: "ui.sidebar_default_put",
  request: { body: layoutBody },
  responses: {
    "200": { description: "The saved default", content: { "application/json": { schema: SavedSidebar } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/ui/sidebar/personal",
  tags: ["ui"],
  summary: "Show your own sidebar layout",
  operationId: "ui.sidebar_personal_get",
  responses: {
    "200": {
      description: "Your layout; `saved` is false while you follow the default",
      content: { "application/json": { schema: SavedSidebar } },
    },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/ui/sidebar/personal",
  tags: ["ui"],
  summary: "Set your own sidebar layout; it always beats the server default",
  operationId: "ui.sidebar_personal_put",
  request: { body: layoutBody },
  responses: {
    "200": { description: "Your saved layout", content: { "application/json": { schema: SavedSidebar } } },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/ui/sidebar/personal",
  tags: ["ui"],
  summary: "Drop your own sidebar layout and follow the server default again",
  operationId: "ui.sidebar_personal_delete",
  responses: {
    "204": { description: "You follow the default" },
  },
});

/** The module's fragment of `/api/openapi.json`, with the running release as its version. */
export function openapi(): OpenApi {
  return moduleOpenApi(registry, {
    title: "omz-ui",
    description: "Omegastar Zero app layout: the server default sidebar and each person's own",
    tags: [{ name: "ui", description: "The sidebar: the server default and your own layout" }],
  });
}
