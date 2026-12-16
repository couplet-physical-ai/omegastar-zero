// A space's settings as optimistic writes: rename, description, icon, archive (PATCH), delete (DELETE ?confirm=key).
// The space and the spaces list change at once and roll back if the server says no.

import { mutate } from "../../data/cache";
import { paths } from "../../data/client";
import { cache, docs } from "../../data/store";
import type { DocSpace, ListOut, SpacePatch } from "../../data/types";

/** What a patch changes on the cached space ("" clears the icon; archived sets archived_at). */
function local(p: SpacePatch): Partial<DocSpace> {
  const out: Partial<DocSpace> = {};
  if (p.name !== undefined) out.name = p.name;
  if (p.description !== undefined) out.description = p.description;
  if (p.icon !== undefined) out.icon = p.icon || null;
  if (p.archived !== undefined) out.archived_at = p.archived ? new Date().toISOString() : null;
  return out;
}

function editSpace(key: string, patch: Partial<DocSpace>) {
  cache.set<DocSpace>(paths.space(key), (s) => (s ? { ...s, ...patch } : s));
  cache.set<ListOut<DocSpace>>(paths.spaces(), (l) => (l ? { ...l, items: l.items.map((s) => (s.key === key ? { ...s, ...patch } : s)) } : l));
}

export function updateSpace(key: string, patch: SpacePatch): Promise<DocSpace> {
  return mutate(cache, {
    touches: [paths.space(key), paths.spaces()],
    apply: () => editSpace(key, local(patch)),
    run: () => docs().updateSpace(key, patch),
    settle: (_c, s) => editSpace(key, s),
    invalidate: [paths.spaces(), paths.tree(key), paths.starred()],
  });
}

/** Soft delete (super admins can restore it for 30 days): it leaves every list at once. */
export function deleteSpace(key: string): Promise<unknown> {
  return mutate(cache, {
    touches: [paths.spaces()],
    apply: () => cache.set<ListOut<DocSpace>>(paths.spaces(), (l) => (l ? { ...l, items: l.items.filter((s) => s.key !== key) } : l)),
    run: () => docs().deleteSpace(key),
    settle: () => cache.set(paths.space(key), undefined),
    invalidate: [paths.spaces(), paths.me(), paths.starred(), /^\/recent/],
  });
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
