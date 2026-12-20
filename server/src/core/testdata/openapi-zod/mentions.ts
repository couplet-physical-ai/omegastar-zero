//! The mentions module's fragment of v0.2.5, declared the way a module does it (test data): the request
//! schemas are its `model.ts` schemas as they validate (core's serde builders, `.describe()` for the doc
//! comments), registered as they are; the answers, plain TypeScript interfaces in the module, get zod
//! schemas for the document only.

import { z } from "zod";

import { serde, string, u16 } from "../../serde/index.ts";
import { moduleOpenApi, OpenApiRegistry } from "../../openapi-zod.ts";
import type { OpenApi } from "../../openapi.ts";

// model.ts

/** The query of `mentions.search` (axum `Query<SearchParams>`). */
export const SearchParams = serde(
  z.object({
    q: string()
      .default("")
      .describe("Words to find in people's names, emails and titles and in page titles; empty lists all."),
    kinds: string()
      .nullish()
      .describe(
        "Comma-separated kinds in result order: `person`, `doc` and the kinds modules add, such as `task`.\n" +
          "Default: every kind you may read.",
      ),
    limit: u16().nullish().describe("Results per page, 1 to 50; default 20."),
    cursor: string()
      .nullish()
      .describe("Opaque `next_cursor` of the previous page, asked with the same `q` and `kinds`."),
  }),
  { name: "SearchParams" },
);

/** The body of `mentions.notify` (`#[serde(deny_unknown_fields)]`). */
export const NotifyInput = serde(
  z.strictObject({
    text: string().describe(
      "Text with mentions in it, `@[Name](person:<id>)`; each person it mentions is told once.",
    ),
    url: string().describe(
      "App path where the text is, which the notification opens, such as `/docs/pages/<id>`.",
    ),
    title: string()
      .nullish()
      .describe('What the text is in, such as a page or task title: "Ada mentioned you in <title>".'),
  }),
  { name: "NotifyInput" },
);

// openapi.ts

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
    .describe("One person, page or other thing to mention."),
);

const HitPage = registry.register("HitPage", z.object({ items: z.array(Hit), next_cursor: z.string().nullish() }));

const Notified = registry.register(
  "Notified",
  z.object({
    notified: z.array(z.uuid()).describe("The people told, in the order the text mentions them."),
    skipped: z
      .array(z.uuid())
      .describe(
        "People mentioned but not told: you, people not in the directory or inactive, or while notifications are off.",
      ),
  }),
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

export function openapi(): OpenApi {
  return moduleOpenApi(registry, {
    title: "omz-mentions",
    description:
      "Omegastar Zero mentions: find people and objects to mention, and notify the people a text mentions",
    tags: [{ name: "mentions", description: "Find people and pages to mention, and tell the people a text mentions" }],
  });
}
