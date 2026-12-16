// Hover or keyboard focus resting on a row for a moment warms that page (the same cache entry the page view reads,
// without counting a visit), the static renderer and (once) the editor's entry, so the click opens at once.

import { paths } from "../../../data/client";
import { cache, docs } from "../../../data/store";
import { loadEditor, loadStatic, saveData } from "../../editorApi";

export const WARM_MS = 120;
const MAX_AGE = 10_000;

let timer: ReturnType<typeof setTimeout> | undefined;
let waiting: string | null = null;
const loading = new Set<string>();
let entryWarmed = false;

export function warm(id: string) {
  const key = paths.page(id);
  if (!loading.has(id) && cache.due(key, MAX_AGE)) {
    loading.add(id);
    void cache
      .fetch(key, () => docs().page(id, { visit: false }), { persist: true })
      .catch(() => {})
      .finally(() => loading.delete(id));
  }
  void loadStatic().catch(() => {});
  // The editor's entry once per session (the module fetch is cached anyway), never on Save-Data.
  if (!entryWarmed && !saveData()) {
    entryWarmed = true;
    void loadEditor().catch(() => (entryWarmed = false));
  }
}

/** Warm `id` once the pointer or focus has stayed on it for WARM_MS. */
export function warmSoon(id: string) {
  if (waiting === id) return;
  cancelWarm();
  waiting = id;
  timer = setTimeout(() => {
    waiting = null;
    warm(id);
  }, WARM_MS);
}

/** Stop waiting (for `id` only, when given). */
export function cancelWarm(id?: string) {
  if (id && waiting !== id) return;
  clearTimeout(timer);
  waiting = null;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
