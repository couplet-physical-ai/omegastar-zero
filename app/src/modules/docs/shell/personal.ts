// Your own personal space: the server makes it on your first /me (a person always has one, an agent none) and never
// lists anyone else's. Picking Docs and a bare /docs link land there (shell/docsMode.ts, shell/deepLink.ts).

import { useEffect } from "react";
import { paths } from "../data/client";
import { cache, docs } from "../data/store";
import type { DocSpace, ListOut, Me } from "../data/types";

/** What lists call it (its name is yours, which reads like an account). */
export const YOUR_SPACE = "Your personal space";

/** Your personal space's key from /me: undefined before /me is in, null when you have none (an agent). */
export const personalKeyOf = (me: Me | undefined): string | null | undefined => (me ? (me.personal_space?.key ?? null) : undefined);

/** Your own personal space: the one /me names; before /me is in, the personal space the list has (only yours). */
export const isYours = (s: Pick<DocSpace, "key" | "kind">, mine: string | null | undefined): boolean =>
  s.kind === "personal" && (mine === undefined || s.key === mine);

/** The spaces a list shows: team and archive spaces and your own personal one, never another person's. */
export const listable = (list: readonly DocSpace[], mine: string | null | undefined): DocSpace[] => list.filter((s) => s.kind !== "personal" || isYours(s, mine));

/** Your personal space's key from the /me in memory (null before it is read, or for an agent). */
export const personalNow = (): string | null => personalKeyOf(cache.peek<Me>(paths.me())) ?? null;

/** Your personal space's key: the /me in memory, else read now; null for an agent, a failure or after `waitMs`. */
export async function personalSpaceKey(waitMs: number): Promise<string | null> {
  const have = cache.peek<Me>(paths.me());
  if (have) return personalKeyOf(have) ?? null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((r) => (timer = setTimeout(r, waitMs, null)));
  const read = cache.fetch<Me>(paths.me(), () => docs().me(), { persist: true }).then((me) => personalKeyOf(me) ?? null, () => null);
  try {
    return await Promise.race([read, late]);
  } finally {
    clearTimeout(timer);
  }
}

// The list was read before the /me that made your personal space (a first visit): it lacks it until read again.
const listedBeforeMe = () => (cache.entry(paths.spaces())?.at ?? 0) < (cache.entry(paths.me())?.at ?? 0);

/** Your personal space's key (personalKeyOf); a space list read before /me made it is read again. */
export function useYourSpace(me: Me | undefined, spaces: ListOut<DocSpace> | undefined): string | null | undefined {
  const mine = personalKeyOf(me);
  useEffect(() => {
    if (!mine || !spaces || spaces.items.some((s) => s.key === mine) || !listedBeforeMe()) return;
    cache.invalidate(paths.spaces());
  }, [mine, spaces]);
  return mine;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
