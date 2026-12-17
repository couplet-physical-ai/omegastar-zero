// The rail's writes: labels and attachments change at once and roll back if the server says no; versions are
// named and restored with the history list refetched behind them.

import { mutate } from "../../../data/cache";
import { paths } from "../../../data/client";
import { cache, docs } from "../../../data/store";
import type { Attachment, ListOut, Page, Version, WriteStored } from "../../../data/types";

/** Labels are one word, lower case, up to 64 characters (API.md §10). */
export const LABEL_RE = /^[^\s,]{1,64}$/;
export const normLabel = (s: string) => s.trim().toLowerCase();

const setLabels = (id: string, labels: string[]) => cache.set<Page>(paths.page(id), (p) => (p ? { ...p, labels } : p));
const labelsNow = (id: string) => cache.peek<Page>(paths.page(id))?.labels ?? [];

export function addLabel(pageId: string, name: string): Promise<{ labels: string[] }> {
  const n = normLabel(name);
  return mutate(cache, {
    touches: [paths.page(pageId)],
    apply: () => setLabels(pageId, labelsNow(pageId).includes(n) ? labelsNow(pageId) : [...labelsNow(pageId), n]),
    run: () => docs().addLabel(pageId, n),
    settle: (_c, r) => setLabels(pageId, r.labels),
    invalidate: [/^\/labels/],
  });
}

export function removeLabel(pageId: string, name: string): Promise<{ labels: string[] }> {
  return mutate(cache, {
    touches: [paths.page(pageId)],
    apply: () => setLabels(pageId, labelsNow(pageId).filter((l) => l !== name)),
    run: () => docs().removeLabel(pageId, name),
    settle: (_c, r) => setLabels(pageId, r.labels),
    invalidate: [/^\/labels/],
  });
}

export function removeAttachment(pageId: string, id: string): Promise<unknown> {
  const key = paths.attachments(pageId);
  return mutate(cache, {
    touches: [key],
    apply: () => cache.set<ListOut<Attachment>>(key, (l) => (l ? { ...l, items: l.items.filter((a) => a.id !== id) } : l)),
    run: () => docs().removeAttachment(id),
    invalidate: [key],
  });
}

export function nameVersion(pageId: string, label: string): Promise<Version> {
  return mutate(cache, { run: () => docs().nameVersion(pageId, label.trim()), invalidate: [paths.versions(pageId)] });
}

export function unnameVersion(pageId: string, n: number): Promise<Version> {
  return mutate(cache, { run: () => docs().unnameVersion(pageId, n), invalidate: [paths.versions(pageId)] });
}

/** The page goes back to version `n` (the server snapshots the head first); open editors get it through the room. */
export function restoreVersion(pageId: string, n: number): Promise<{ content_rev: number | null; version: number } & WriteStored> {
  return mutate(cache, { run: () => docs().restoreVersion(pageId, n), invalidate: [paths.versions(pageId), paths.page(pageId)] });
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
