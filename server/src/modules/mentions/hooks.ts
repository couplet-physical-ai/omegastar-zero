// Kinds of mention that other modules find.
// A module registers a `SearchHook` when the server starts.
// `mentions.search` then asks it, as the caller, for hits of its kind, after people and pages.
// Tasks registers `task`, which its engine finds.

import type { Actor, AppState } from "../../core/index.ts";

/** What a hook is asked. */
export interface HookQuery {
  /** The caller's words, trimmed. Empty asks for everything; a hook may then answer nothing. */
  q: string;
  /**
   * How many hits to skip, best first. Rust's `usize` maps to a number here.
   * The cursor and SQL bind keep offsets exact through `i64::MAX` as a `bigint`.
   * Above 2^53, JavaScript numbers round to the nearest double.
   * The task hook caps `offset + take` at `u32::MAX` and skips that many hits.
   * Every offset from 2^32 on returns no hits, matching Rust.
   */
  offset: number;
  /** The most hits to answer after those. */
  take: number;
}

/** One thing to mention, of the hook's kind. */
export interface HookHit {
  /** The id stored in the markup, `@[label](<kind>:<id>)`. */
  id: string;
  /** The name shown after `@`. */
  label: string;
  /** A second line, such as a task's ref. */
  detail: string;
  /** The app path that opens it. */
  url: string;
}

export type HookFuture = Promise<HookHit[]>;

/** A kind of mention a module finds on its own. */
export interface SearchHook {
  /**
   * The kind, as written in markup: `task` in `@[Pour the slab](task:<id>)`.
   * `person` and `doc` belong to the mentions module and stay its own.
   */
  kind(): string;
  /** The module that must be on for the kind to add hits. */
  module(): string;
  /** The permission that lets the caller search the kind, named when they lack it. */
  permission(): string;
  /** Whether the caller may search the kind. */
  readableBy(actor: Actor): boolean;
  /**
   * The hits for `query`, found as `actor`.
   * A rejection leaves the kind out of the answer, so people and pages still come back.
   */
  search(state: AppState, actor: Actor, query: HookQuery): HookFuture;
}

const HOOKS: SearchHook[] = [];

/** Adds `hook`, in place of a hook registered before with the same kind. */
export function register(hook: SearchHook): void {
  const known = HOOKS.findIndex((registered) => registered.kind() === hook.kind());
  if (known === -1) {
    HOOKS.push(hook);
  } else {
    HOOKS[known] = hook;
  }
}

/** The hook of `kind`, when one is registered. */
export function find(kind: string): SearchHook | undefined {
  return all().find((hook) => hook.kind() === kind);
}

/** Every registered hook, in the order they were first registered. */
export function all(): SearchHook[] {
  return [...HOOKS];
}
