// Tasks in `mentions.search`: the kind `task`, which the engine finds with the caller's own key.
// A hit is `@[<title>](task:<id>)`, shows the task's ref and opens `/tasks/<id>`, as the app opens a task mention.

import type { Actor, AppState } from "../../core/index.ts";
import type { hooks } from "../mentions/index.ts";
import { READ, find, mayRead } from "./api.ts";
import { ID } from "./index.ts";
import type { Hit } from "./model.ts";

const U32_MAX = 4_294_967_295;

/** The hook `start` registers. */
export class TaskMentions implements hooks.SearchHook {
  kind(): string {
    return "task";
  }

  module(): string {
    return ID;
  }

  permission(): string {
    return READ;
  }

  readableBy(actor: Actor): boolean {
    try {
      mayRead(actor);
      return true;
    } catch {
      return false;
    }
  }

  /** The engine searches only for words, so an empty `q` finds nothing. */
  async search(state: AppState, actor: Actor, query: hooks.HookQuery): Promise<hooks.HookHit[]> {
    if (query.q === "") return [];
    const wanted = Math.min(query.offset + query.take, U32_MAX);
    const found = await find(state, actor, query.q, wanted, null);
    return found.slice(query.offset).map(hookHit);
  }
}

export const MENTIONS: TaskMentions = new TaskMentions();

export function hookHit(hit: Hit): hooks.HookHit {
  return {
    id: hit.id,
    label: hit.title,
    detail: hit.ref,
    url: `/tasks/${hit.id}`,
  };
}
