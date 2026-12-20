/**
 * Newly granted people receive one share notification per person key.
 * Recipients are planned before the write, and only added people are included.
 * The audit row is stored in the write transaction. Delivery follows commit.
 */
import type { AppState } from "../../core/index.ts";

import { type Caller, Level } from "./caller.ts";
import type { Tx } from "./db/index.ts";
import { parseUuid } from "./http.ts";
import * as notify from "./m3/notify/index.ts";

/** The people `after` names by person key who `before` did not name, with their new level, in `after`'s order. */
export function added(
  before: readonly (readonly [string, Level])[],
  after: readonly (readonly [string, Level])[],
): [string, Level][] {
  const old = new Set(before.map(([key]) => key));
  const seen = new Set<string>();
  const out: [string, Level][] = [];
  for (const [key, level] of after) {
    if (old.has(key) || !key.startsWith("person:")) {
      continue;
    }
    const parsed = parseUuid(key.slice("person:".length));
    if (!parsed.ok || seen.has(parsed.uuid)) {
      continue;
    }
    seen.add(parsed.uuid);
    out.push([parsed.uuid, level]);
  }
  return out;
}

/**
 * Before the write: a `share` item for each added person, never the caller;
 * the view check waits for [`insertIn`].
 */
export async function plan(
  state: AppState,
  caller: Caller,
  page: string,
  people: readonly (readonly [string, Level])[],
): Promise<notify.Prepared> {
  return notify.prepareDeferred(state, [caller.personId()], outgoing(page, people));
}

/** Inside the write, after the grants and before its own audit: the people who can view the page now. */
export async function insertIn(tx: Tx, caller: Caller, prepared: notify.Prepared): Promise<notify.Outgoing[]> {
  return notify.insertIn(tx, caller, prepared);
}

/**
 * After an access change on `page` has committed: [`added`] people who can view it now are told. Returns how
 * many were told.
 */
export async function shared(
  state: AppState,
  caller: Caller,
  page: string,
  before: readonly (readonly [string, Level])[],
  after: readonly (readonly [string, Level])[],
): Promise<number> {
  return notify.send(state, caller, outgoing(page, added(before, after)));
}

function outgoing(page: string, people: readonly (readonly [string, Level])[]): notify.Outgoing[] {
  return people.map(([person, level]) => {
    const item = notify.Outgoing.new(person, notify.Kind.Share, page);
    item.data["level"] = Level.name(level);
    return item;
  });
}
