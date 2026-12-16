// Making a team space from the switcher (Create a space). Your personal space is never made here: /me makes it.

import { mutate } from "../../data/cache";
import { paths } from "../../data/client";
import { cache, docs } from "../../data/store";
import type { DocSpace, ListOut, NewSpace } from "../../data/types";

/** The new space joins the cached list at once, so the switcher shows it before the refetch lands. */
function settleSpace(space: DocSpace) {
  cache.set(paths.space(space.key), space);
  cache.set<ListOut<DocSpace>>(paths.spaces(), (l) => (l ? { ...l, items: [space, ...l.items.filter((s) => s.key !== space.key)] } : l));
}

export function createSpace(b: NewSpace): Promise<DocSpace> {
  return mutate(cache, {
    run: () => docs().createSpace(b),
    settle: (_c, space) => settleSpace(space),
    invalidate: [paths.spaces(), paths.me()],
  });
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
