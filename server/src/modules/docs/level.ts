/**
 * Leaf declarations from `caller.ts`: access levels, origins, permissions, and principal-cache bounds. This module
 * imports no other docs files, so cyclic importers can read these values during initialization. `caller.ts` re-exports
 * them.
 */
import { z } from "zod";

import { serde } from "../../core/index.ts";
import { access as rules } from "../../lib/docmodel/index.ts";

/** A person's principals are reused this long; a change in People or in group membership lands within it. */
export const PRINCIPALS_TTL = 30_000; // ms
export const CACHE_SWEEP_AT = 4096;

/** The permission every docs read needs before any access list is consulted. */
export const READ = "docs:read";
/** The permission every docs write needs before any access list is consulted. */
export const WRITE = "docs:write";
/** Docs-wide administration: settings, health, imports, restoring spaces and global templates. */
export const DOCS_ADMIN = "docs:admin";

const LEVELS = ["view", "comment", "edit", "admin"] as const;

/** view < comment < edit < admin, stored as 1 to 4. Serialized snake_case (`"view"`, …). */
export type Level = (typeof LEVELS)[number];

export const Level = {
  View: "view",
  Comment: "comment",
  Edit: "edit",
  Admin: "admin",
  /** Every level, lowest first. */
  ALL: LEVELS,

  code(level: Level): number {
    switch (level) {
      case "view":
        return rules.VIEW;
      case "comment":
        return rules.COMMENT;
      case "edit":
        return rules.EDIT;
      case "admin":
        return rules.ADMIN;
    }
  },

  /** The level as the database stores it. */
  rank(level: Level): number {
    return Level.code(level);
  },

  /** The level for a stored or computed rank; 0 (no access) and anything else is `null`. */
  fromRank(rank: number): Level | null {
    return LEVELS.find((level) => Level.rank(level) === rank) ?? null;
  },

  name(level: Level): string {
    return level;
  },

  /** `Ord::cmp`: negative when `a` is below `b`, 0 when equal, positive above. */
  cmp(a: Level, b: Level): number {
    return Level.rank(a) - Level.rank(b);
  },

  /** `Ord::max`: the higher of two levels. */
  max(a: Level, b: Level): Level {
    return Level.rank(b) >= Level.rank(a) ? b : a;
  },

  /** `Ord::min`: the lower of two levels. */
  min(a: Level, b: Level): Level {
    return Level.rank(b) < Level.rank(a) ? b : a;
  },

  /** `a < b`. */
  lt(a: Level, b: Level): boolean {
    return Level.rank(a) < Level.rank(b);
  },

  /** `a >= b`. */
  ge(a: Level, b: Level): boolean {
    return Level.rank(a) >= Level.rank(b);
  },

  /** A level as serde reads it: exactly one of the four names. */
  is(value: unknown): value is Level {
    return typeof value === "string" && (LEVELS as readonly string[]).includes(value);
  },
} as const;

/** The zod schema of a [`Level`] on the wire (`enum Level`, `DocsLevel`). */
export const LevelSchema = serde(z.enum(LEVELS), { name: "Level" });

/** The active person behind a request and the keys People and group membership give them. */
export interface Principals {
  person_id: string;
  email: string;
  name: string;
  /** `everyone`, `person:`, `department:`, `team:` and `group:` keys, sorted. */
  keys: string[];
}

/** How a request reached docs. */
export type Origin = "Direct" | "Agent";

export const Origin = {
  /** A client called the API itself. */
  Direct: "Direct",
  /** An agent called it through MCP. */
  Agent: "Agent",
} as const;
