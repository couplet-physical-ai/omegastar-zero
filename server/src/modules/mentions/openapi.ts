//! The mentions module's OpenAPI fragment, generated from zod: the request schemas are the `model.ts` ones as
//! they validate; the answers, TypeScript interfaces in `model.ts`, get zod schemas for the document only.

import { z } from "zod";

import { moduleOpenApi, type OpenApi, OpenApiRegistry, VERSION } from "../../core/index.ts";
import {
  type Hit as HitT,
  type HitPage as HitPageT,
  type Notified as NotifiedT,
  NotifyInput,
  SearchParams,
} from "./model.ts";

const registry = new OpenApiRegistry();

const Hit = registry.register(
  "Hit",
  z
    .object({
      kind: z.string().describe("`person`, `doc`, or a kind a module adds, such as `task`."),
      id: z.string().describe("A person's or page's UUID, or the id the module gives, such as a task's."),
      label: z.string().describe("The name shown after `@`."),
      detail: z.string().describe("A person's email, the space a page is in, or a task's ref."),
      url: z.string().describe("App path that opens it."),
      markup: z.string().describe("What to store for this mention, `@[label](kind:id)`."),
    })
    .describe("One person, page or other thing to mention.") satisfies z.ZodType<HitT>,
);

// `next_cursor` is a plain `Option` (always written, `null` on the last page); utoipa lists it as not required.
const HitPage = registry.register(
  "HitPage",
  z.object({ items: z.array(Hit), next_cursor: z.string().nullish() }) satisfies z.ZodType<
    Omit<HitPageT, "next_cursor"> & { next_cursor?: string | null }
  >,
);

const Notified = registry.register(
  "Notified",
  z.object({
    notified: z.array(z.uuid()).describe("The people told, in the order the text mentions them."),
    skipped: z
      .array(z.uuid())
      .describe(
        "People mentioned but not told: you, people not in the directory or inactive, or while notifications are off.",
      ),
  }) satisfies z.ZodType<NotifiedT>,
);

registry.registerPath({
  method: "post",
  path: "/api/v1/mentions/notify",
  tags: ["mentions"],
  summary: "Tell the people a text mentions, as the caller, with a link to where the text is",
  operationId: "mentions.notify",
  request: {
    body: { content: { "application/json": { schema: registry.register("NotifyInput", NotifyInput) } }, required: true },
  },
  responses: {
    "200": { description: "Who was told and who was not", content: { "application/json": { schema: Notified } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/mentions/search",
  tags: ["mentions"],
  summary: "Find people, pages and tasks to mention, best match first, as the caller may see them",
  operationId: "mentions.search",
  request: { query: SearchParams },
  responses: {
    "200": {
      description: "A page of people, pages and the kinds modules add",
      content: { "application/json": { schema: HitPage } },
    },
  },
});

/** The module's fragment, with `info.version` the server's. */
export function openapi(): OpenApi {
  return moduleOpenApi(registry, {
    title: "omz-mentions",
    version: VERSION,
    description:
      "Omegastar Zero mentions: find people and objects to mention, and notify the people a text mentions",
    tags: [{ name: "mentions", description: "Find people and pages to mention, and tell the people a text mentions" }],
  });
}
