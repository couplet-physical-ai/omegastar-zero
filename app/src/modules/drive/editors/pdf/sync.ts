// Keeps EmbedPDF's annotations and the file's live room in step (glue: EmbedPDF has no Yjs binding). Local changes
// go into the room's Y.Map as whole annotations (last writer wins per annotation); changes from others come back
// through the same create/update/delete calls a person's own edits use. Undo history is left out on purpose, so
// nobody can undo someone else's annotation.
import type { PdfAnnotationObject } from "@embedpdf/models";
import * as Y from "yjs";

import { ANNOTATIONS, META, canRecreate, fromShared, isSeeded, isShared, plan, toShared, type SharedAnnotation } from "./annots";

/** The part of EmbedPDF's annotation scope (`useAnnotation(id).provides`) the glue uses. */
export interface AnnotationScopeLike {
  getState(): { hasPendingChanges: boolean };
  getAnnotations(): ReadonlyArray<Tracked>;
  getAnnotationById(id: string): Tracked | null;
  createAnnotation(pageIndex: number, annotation: PdfAnnotationObject): void;
  updateAnnotation(pageIndex: number, id: string, patch: Partial<PdfAnnotationObject>): void;
  deleteAnnotation(pageIndex: number, id: string): void;
  onAnnotationEvent(listener: (event: AnnotationEventLike) => void): () => void;
}

/** An annotation as the plugin tracks it; a deleted one stays until the engine has removed it. */
export interface Tracked {
  object: PdfAnnotationObject;
  commitState?: string;
}

export type AnnotationEventLike =
  | { type: "create" | "update" | "delete"; annotation: PdfAnnotationObject; pageIndex: number; committed: boolean }
  | { type: "loaded"; total: number };

export interface BindOptions {
  doc: Y.Doc;
  scope: AnnotationScopeLike;
  /** This client copies the file's annotations into an empty room. */
  seeder: boolean;
  seeded(): void;
  /** A viewer never writes; a change that slips through is put back from the room. */
  readOnly: boolean;
  /** A local change Save would store. */
  onChange(): void;
}

/** The annotation unless the plugin is about to remove it. */
const live = (tracked: Tracked | null | undefined) => (tracked && tracked.commitState !== "deleted" ? tracked.object : null);

/** Starts syncing; call once the document's annotations have loaded. Answers the function that stops it. */
export function bindAnnotations({ doc, scope, seeder, seeded, readOnly, onChange }: BindOptions): () => void {
  const map = doc.getMap<SharedAnnotation>(ANNOTATIONS);
  const meta = doc.getMap<unknown>(META);
  const origin = { pdfEditor: true };
  /** Room id → the id this client's file gave the same annotation, where they differ. */
  let aliases = new Map<string, string>();
  let applying = false;

  const localIdOf = (sharedId: string) => aliases.get(sharedId) ?? sharedId;
  const sharedIdOf = (localId: string) => {
    for (const [sharedId, mine] of aliases) if (mine === localId) return sharedId;
    return localId;
  };
  const localList = () =>
    scope
      .getAnnotations()
      .filter((tracked) => live(tracked))
      .map((tracked) => toShared(tracked.object));
  let stopped = false;
  /** Runs once the plugin has written every pending change, so a delete and a create of one id cannot cross. */
  const whenSettled = (run: () => void) => {
    const attempt = () => {
      if (stopped) return;
      if (scope.getState().hasPendingChanges) setTimeout(attempt, 30);
      else run();
    };
    attempt();
  };

  const apply = (run: () => void) => {
    applying = true;
    try {
      run();
    } finally {
      applying = false;
    }
  };

  const createLocal = (entry: SharedAnnotation) => {
    if (canRecreate(entry)) scope.createAnnotation(entry.pageIndex, fromShared(entry));
  };
  const updateLocal = (entry: SharedAnnotation) => {
    const { id, ...patch } = fromShared(entry);
    const current = live(scope.getAnnotationById(id));
    if (!current) return;
    if (current.pageIndex !== entry.pageIndex) {
      // Now on another page: EmbedPDF patches within a page, so it is replaced once the removal is written.
      scope.deleteAnnotation(current.pageIndex, id);
      whenSettled(() => apply(() => (live(scope.getAnnotationById(id)) ? undefined : createLocal(entry))));
      return;
    }
    scope.updateAnnotation(entry.pageIndex, id, patch);
  };

  /** Makes the file's annotations match the room's. */
  const reconcile = () => {
    const steps = plan(localList(), [...map.values()], aliases);
    aliases = steps.aliases;
    apply(() => {
      for (const one of steps.remove) scope.deleteAnnotation(one.pageIndex, one.id);
      for (const one of steps.update) updateLocal(one);
      for (const one of steps.create) createLocal(one);
    });
  };

  /** One annotation the room changed. */
  const applyRemote = (sharedId: string) => {
    const entry = map.get(sharedId);
    const localId = localIdOf(sharedId);
    const mine = live(scope.getAnnotationById(localId));
    apply(() => {
      if (!entry) {
        if (mine) scope.deleteAnnotation(mine.pageIndex, localId);
        aliases.delete(sharedId);
      } else if (!mine) createLocal(entry);
      else {
        const steps = plan([toShared(mine)], [{ ...entry, id: localId }]);
        for (const one of steps.update) updateLocal(one);
      }
    });
  };

  /** The file's annotations have been matched to the room's (false until the room is seeded, and again once
   *  the frame empties the room to fill it from a newer file). */
  let matched = false;
  const onMap = (event: Y.YMapEvent<SharedAnnotation>, transaction: Y.Transaction) => {
    if (transaction.origin === origin || !matched) return;
    for (const key of event.keysChanged) applyRemote(key);
  };
  const onMeta = (_event: Y.YMapEvent<unknown>, transaction: Y.Transaction) => {
    if (transaction.origin === origin) return;
    const seededNow = isSeeded(doc);
    if (seededNow && !matched) reconcile();
    matched = seededNow;
  };

  const write = (run: () => void) => doc.transact(run, origin);

  const offEvents = scope.onAnnotationEvent((event) => {
    if (event.type === "loaded" || event.committed || applying || !isShared(event.annotation)) return;
    const localId = event.annotation.id;
    const sharedId = sharedIdOf(localId);
    if (readOnly) {
      // Put it back as the room has it, once the plugin has written the slip.
      if (map.has(sharedId) || isSeeded(doc)) whenSettled(() => applyRemote(sharedId));
      return;
    }
    if (event.type === "delete") {
      write(() => map.delete(sharedId));
      aliases.delete(sharedId);
    } else {
      const now = live(scope.getAnnotationById(localId)) ?? event.annotation;
      write(() => map.set(sharedId, { ...toShared(now), id: sharedId }));
    }
    onChange();
  });

  if (isSeeded(doc)) {
    reconcile();
    matched = true;
  } else if (seeder) {
    // The room is empty: it starts from the file's own annotations.
    write(() => {
      map.clear();
      for (const one of localList()) if (isShared(one)) map.set(one.id, one);
      meta.set("seeded", true);
    });
    matched = true;
    seeded();
  }
  map.observe(onMap);
  meta.observe(onMeta);

  return () => {
    stopped = true;
    offEvents();
    map.unobserve(onMap);
    meta.unobserve(onMeta);
  };
}
