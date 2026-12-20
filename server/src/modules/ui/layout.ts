//! A sidebar layout and the rules that merge one layout over another.
//!
//! Error convention: `layoutValidate` throws `OmzError.badRequest("invalid_sidebar", …)` as the Rust
//! `Layout::validate` returned `Err(Error::BadRequest { … })`; the handlers let it propagate.

import { z } from "zod";

import { OmzError, serde } from "../../core/index.ts";

/** Modules the sidebar pins while nobody has saved a layout: the v0.2 rule. */
export const BUILT_IN_PINNED: readonly string[] = ["tasks", "chat", "docs"];

/** Most modules one layout may name. */
export const MAX_MODULES = 200;

const MAX_ID_CHARS = 64;

/**
 * Which modules sit at the top of the sidebar and which wait under More, each list in order.
 * A module named in neither list goes under More, after the ones listed.
 * Wire shape: `{"pinned": […], "more": […]}`; serde `deny_unknown_fields`, `more` defaults to `[]`.
 */
export interface Layout {
  /** Module ids shown at the top of the sidebar and in the phone's tab bar, such as `["tasks", "chat"]`. */
  pinned: string[];
  /** Module ids under More, in order. */
  more: string[];
}

/** `Layout::default()`: both lists empty. */
export function layoutDefault(): Layout {
  return { pinned: [], more: [] };
}

/** Tasks, Chat and Docs pinned, everything else under More. */
export function layoutBuiltIn(): Layout {
  return { pinned: [...BUILT_IN_PINNED], more: [] };
}

/** Checks the ids: lowercase module ids, each named once, at most [`MAX_MODULES`]. */
export function layoutValidate(layout: Layout): void {
  const all = [...layout.pinned, ...layout.more];
  if (all.length > MAX_MODULES) {
    throw invalid(`a layout names at most ${MAX_MODULES} modules`);
  }
  const seen = new Set<string>();
  for (const id of all) {
    if (!isModuleId(id)) {
      throw invalid(`\`${id}\` is not a module id; ids are lowercase letters, digits, \`-\` and \`_\``);
    }
    if (seen.has(id)) {
      throw invalid(`\`${id}\` is listed twice`);
    }
    seen.add(id);
  }
}

/** Whether the layout names module `id`. */
export function layoutNames(layout: Layout, id: string): boolean {
  return layout.pinned.includes(id) || layout.more.includes(id);
}

/** This layout, with every module it leaves out placed as in `fallback`, after its own. */
export function layoutOver(layout: Layout, fallback: Layout): Layout {
  const missing = (ids: readonly string[]): string[] => ids.filter((id) => !layoutNames(layout, id));
  return {
    pinned: [...layout.pinned, ...missing(fallback.pinned)],
    more: [...layout.more, ...missing(fallback.more)],
  };
}

/** Keeps only the modules `keep` accepts (returns a new layout; the Rust method consumed `self`). */
export function layoutOnly(layout: Layout, keep: (id: string) => boolean): Layout {
  return { pinned: layout.pinned.filter((id) => keep(id)), more: layout.more.filter((id) => keep(id)) };
}

/** Structural equality, as the derived `PartialEq`. */
export function layoutEquals(a: Layout, b: Layout): boolean {
  return sameList(a.pinned, b.pinned) && sameList(a.more, b.more);
}

function sameList(x: readonly string[], y: readonly string[]): boolean {
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

function isModuleId(id: string): boolean {
  // `id.len()` counts UTF-8 bytes; every accepted char is ASCII, so a non-ASCII id fails below anyway.
  const first = id.charCodeAt(0);
  if (id.length === 0 || !(first >= 0x61 && first <= 0x7a)) return false;
  if (Buffer.byteLength(id, "utf8") > MAX_ID_CHARS) return false;
  for (let i = 1; i < id.length; i += 1) {
    const c = id.charCodeAt(i);
    const ok = (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39) || c === 0x2d || c === 0x5f;
    if (!ok) return false;
  }
  return true;
}

function invalid(message: string): OmzError {
  return OmzError.badRequest("invalid_sidebar", message);
}

/** Where the layout the caller sees comes from (serde `rename_all = "snake_case"`). */
export type Source =
  /** The caller's own layout, over the default. */
  | "personal"
  /** The default an admin saved. */
  | "default"
  /** Nobody saved one: Tasks, Chat and Docs pinned. */
  | "built_in";

/** The layout that applies to someone with this `personal` layout on a server with this `default`. */
export function effective(personal: Layout | undefined, fallbackDefault: Layout | undefined): [Source, Layout] {
  const fallback =
    fallbackDefault === undefined
      ? layoutBuiltIn()
      : { pinned: [...fallbackDefault.pinned], more: [...fallbackDefault.more] };
  if (personal !== undefined) return ["personal", layoutOver(personal, fallback)];
  if (fallbackDefault !== undefined) return ["default", fallback];
  return ["built_in", fallback];
}

/**
 * serde's derived `Deserialize` of [`Layout`] for core's serde layer: `deny_unknown_fields` (`.strict()`),
 * `pinned` required, `more` `#[serde(default)]` (missing is `[]`; `null` is `invalid type: null, expected a
 * sequence`, as serde gives `null` no default). `jsonBody(c, LayoutSchema)` is axum's `Json<Layout>`.
 */
export const LayoutSchema = serde(
  z.object({ pinned: z.array(z.string()), more: z.array(z.string()).default([]) }).strict(),
  { name: "Layout" },
);
