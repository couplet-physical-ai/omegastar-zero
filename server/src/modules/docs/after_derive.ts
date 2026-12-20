/**
 * What follows a derive that changed a page, whichever writer it came from: REST, block ops, a restore, a socket
 * edit or the sweep. First the page event, then the author's edit in recent pages, the body's mention notifications
 * and the watchers. They are credited to the person whose update the derive folded in last.
 * None of it can undo the derive; failures are logged.
 */

import { type AppState, logger } from "../../core/index.ts";

import { Caller } from "./caller.ts";
import { publish } from "./events.ts";
import * as health from "./health.ts";
import { bodySavedNamed } from "./m3/mentions/index.ts";
import { record as recordVisit } from "./recent.ts";
import type { Author } from "./room/index.ts";
import type { DocRoom } from "./room/store.ts";
import { pageEdited } from "./watch.ts";

const log = logger("omz_docs::after_derive");

/**
 * A derive that wrote new content: the body's text (`to_text`) and the people it names (`mentions`). The derive
 * reads them, in the blocking pool for a large page. The notices never walk the document on the event loop.
 */
export interface Changed {
  rev: number;
  space_id: string;
  text: string;
  mentions: string[];
  author: Author;
}

/** Publishes the page event, then tells the people the body newly names and the page's watchers. */
export async function changed(room: DocRoom, c: Changed): Promise<void> {
  const state = room.store().state();
  if (state === null) {
    return;
  }
  publish(state, { type: "page", page_id: room.id, space_id: c.space_id, op: "content", content_rev: c.rev });
  const person = c.author.person;
  if (person === null) {
    return;
  }
  // The page goes on its author's "Edited by you" list (`GET /recent?edited=true`).
  try {
    await recordVisit(state.db().sql, person, room.id, true);
  } catch (e) {
    log.warn("recording the edit in recent pages failed", {
      page: room.id,
      error: e instanceof Error ? e.message : String(e),
    });
  }
  try {
    await tell(state, person, room.id, c);
  } catch (e) {
    log.warn("mention and watch notices after a derive failed", {
      page: room.id,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

/** A derive that failed: a timed-out database acquire is counted. */
export function errored(room: DocRoom, e: unknown): void {
  const state = room.store().state();
  if (state !== null) {
    health.notePoolTimeout(state, e);
  }
}

/** Counts a page whose derive fails. */
export function failing(room: DocRoom): void {
  const state = room.store().state();
  if (state !== null) {
    health.counters(state).derive_failing_pages += 1;
  }
}

async function tell(state: AppState, person: string, page: string, c: Changed): Promise<void> {
  const caller = await Caller.reader(state, person);
  if (caller === null) {
    return;
  }
  await bodySavedNamed(state, caller, page, c.text, c.mentions);
  await pageEdited(state, caller, page);
}
