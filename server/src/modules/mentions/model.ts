import { z } from "zod";

import { type Actor, serde, string, u16 } from "../../core/index.ts";
import { PERSON } from "./markup.ts";

/** What a mention of the mentions module's own points at; other kinds come from `./hooks.ts`. */
export type MentionKind = "person" | "doc";

export const MentionKind = {
  ALL: ["person", "doc"] as const satisfies readonly MentionKind[],

  asStr(kind: MentionKind): string {
    return kind === "person" ? PERSON : "doc";
  },

  module(kind: MentionKind): string {
    return kind === "person" ? "people" : "docs";
  },

  readableBy(kind: MentionKind, actor: Actor): boolean {
    if (kind === "person") {
      return actor.can("people:read");
    }
    return ["docs:read", "docs:write", "docs:admin"].some((permission) => actor.can(permission));
  },

  /** Throws the caller's `Forbidden` (or `Unauthorized`) for `<module>:read` unless they may read `kind`. */
  require(kind: MentionKind, actor: Actor): void {
    if (!MentionKind.readableBy(kind, actor)) {
      actor.require(`${MentionKind.module(kind)}:read`);
    }
  },
};

/** The query of `mentions.search` (axum `Query<SearchParams>`). */
export const SearchParams = serde(
  z.object({
    /** Words to find in people's names, emails and titles and in page titles; empty lists all. */
    q: string()
      .default("")
      .describe("Words to find in people's names, emails and titles and in page titles; empty lists all."),
    /**
     * Comma-separated kinds in result order: `person`, `doc` and the kinds modules add, such as `task`.
     * Default: every kind you may read.
     */
    kinds: string()
      .nullish()
      .describe(
        "Comma-separated kinds in result order: `person`, `doc` and the kinds modules add, such as `task`.\n" +
          "Default: every kind you may read.",
      ),
    /** Results per page, 1 to 50; default 20. */
    limit: u16().nullish().describe("Results per page, 1 to 50; default 20."),
    /** Opaque `next_cursor` of the previous page, asked with the same `q` and `kinds`. */
    cursor: string()
      .nullish()
      .describe("Opaque `next_cursor` of the previous page, asked with the same `q` and `kinds`."),
  }),
  { name: "SearchParams" },
);
export type SearchParams = z.output<typeof SearchParams>;

/** One person, page or other thing to mention. */
export interface Hit {
  /** `person`, `doc`, or a kind a module adds, such as `task`. */
  kind: string;
  /** A person's or page's UUID, or the id the module gives, such as a task's. */
  id: string;
  /** The name shown after `@`. */
  label: string;
  /** A person's email, the space a page is in, or a task's ref. */
  detail: string;
  /** App path that opens it. */
  url: string;
  /** What to store for this mention, `@[label](kind:id)`. */
  markup: string;
}

export interface HitPage {
  items: Hit[];
  next_cursor: string | null;
}

/** The body of `mentions.notify` (`#[serde(deny_unknown_fields)]`). */
export const NotifyInput = serde(
  z.strictObject({
    /** Text with mentions in it, `@[Name](person:<id>)`; each person it mentions is told once. */
    text: string().describe(
      "Text with mentions in it, `@[Name](person:<id>)`; each person it mentions is told once.",
    ),
    /** App path where the text is, which the notification opens, such as `/docs/pages/<id>`. */
    url: string().describe(
      "App path where the text is, which the notification opens, such as `/docs/pages/<id>`.",
    ),
    /** What the text is in, such as a page or task title: "Ada mentioned you in <title>". */
    title: string()
      .nullish()
      .describe('What the text is in, such as a page or task title: "Ada mentioned you in <title>".'),
  }),
  { name: "NotifyInput" },
);
export type NotifyInput = z.output<typeof NotifyInput>;

export interface Notified {
  /** The people told, in the order the text mentions them. */
  notified: string[];
  /** People mentioned but not told: you, people not in the directory or inactive, or while notifications are off. */
  skipped: string[];
}
