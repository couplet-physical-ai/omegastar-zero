/**
 * Files in `mentions.search`: the kind `file`, found by name as the writer. A hit is `@[<name>](file:<mention id>)`
 * and opens `/drive/items/<item id>`. Mention ids are letters, digits and `-` (contract/mentions.md), so
 * the engine's `$` and `!` are written `--s` and `--n`, which its ids (UUIDs joined by `$` and `!`) never hold.
 */

import type { Actor, AppState } from "../../core/index.ts";
import type { hooks } from "../mentions/index.ts";
import { asPerson } from "./backend.ts";
import { backendOf } from "./context.ts";
import { ID, READ } from "./model.ts";
import { itemUrl } from "./notices.ts";

export class FileMentions implements hooks.SearchHook {
  kind(): string {
    return "file";
  }

  module(): string {
    return ID;
  }

  permission(): string {
    return READ;
  }

  readableBy(actor: Actor): boolean {
    return actor.can(READ) && actor.person() !== undefined;
  }

  async search(state: AppState, actor: Actor, query: hooks.HookQuery): Promise<hooks.HookHit[]> {
    const person = actor.person();
    if (query.q.trim() === "" || person === undefined) return [];
    const backend = await backendOf(state);
    const hits = await backend.search(asPerson(person), { q: query.q.trim(), drive_id: null, content: false, limit: query.offset + query.take });
    return hits.slice(query.offset).map((hit) => ({ id: mentionId(hit.item.id), label: hit.item.name, detail: hit.item.path, url: itemUrl(hit.item.id) }));
  }
}

/** An item id as a mention id. */
export function mentionId(itemId: string): string {
  return itemId.replaceAll("$", "--s").replaceAll("!", "--n");
}

/** The item id a mention id stands for. */
export function itemIdOf(mention: string): string {
  return mention.replaceAll("--s", "$").replaceAll("--n", "!");
}

export const MENTIONS = new FileMentions();
