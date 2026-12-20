// The PDF editor's shared state: every annotation of the file as JSON in a Y.Map of the file's live room, keyed
// by the annotation's id. EmbedPDF has no Yjs binding of its own, so this file and sync.ts are the glue
// between its annotation events and the room. Plain data only here (no DOM, no Vite imports): the server can use it
// under Bun.
import { PdfAnnotationSubtype, type PdfAnnotationObject } from "@embedpdf/models";
import type * as Y from "yjs";

/** The Y.Map that holds the annotations, `id → SharedAnnotation`. */
export const ANNOTATIONS = "pdf.annotations";
/** The Y.Map with room facts: `seeded` is true once the seeder copied the file's own annotations into the room. */
export const META = "pdf.meta";

/** One annotation as stored in the room: EmbedPDF's annotation object as JSON, dates as ISO strings. */
export type SharedAnnotation = { id: string; type: PdfAnnotationSubtype; pageIndex: number } & Record<string, unknown>;

/** Types the room does not carry: form fields, links and popups belong to the file and nobody edits them here. */
const FILE_ONLY = new Set<PdfAnnotationSubtype>([PdfAnnotationSubtype.WIDGET, PdfAnnotationSubtype.LINK, PdfAnnotationSubtype.POPUP]);

/** Types that cannot be created again from JSON alone (a stamp needs its picture): the room may move or delete them only. */
const NOT_RECREATED = new Set<PdfAnnotationSubtype>([PdfAnnotationSubtype.STAMP]);

export const isShared = (annotation: { type: PdfAnnotationSubtype }): boolean => !FILE_ONLY.has(annotation.type);
export const canRecreate = (annotation: { type: PdfAnnotationSubtype }): boolean => !NOT_RECREATED.has(annotation.type);

const DATE_KEYS = ["created", "modified"] as const;

/** The JSON form of an annotation (Dates become ISO strings, undefined fields drop out). */
export function toShared(annotation: PdfAnnotationObject): SharedAnnotation {
  return JSON.parse(JSON.stringify(annotation)) as SharedAnnotation;
}

/** Back to the object EmbedPDF takes. */
export function fromShared(shared: SharedAnnotation): PdfAnnotationObject {
  const copy: Record<string, unknown> = structuredClone(shared);
  for (const key of DATE_KEYS) {
    const value = copy[key];
    if (typeof value === "string") copy[key] = new Date(value);
  }
  return copy as unknown as PdfAnnotationObject;
}

/** Fields that do not make two annotations different: ids, timestamps, the appearance bits the engine adds, the author. */
const IGNORED = new Set(["id", "created", "modified", "appearanceModes", "author"]);

function canonical(value: unknown): unknown {
  if (typeof value === "number") return Math.round(value * 100) / 100;
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).toSorted()) {
      const field = (value as Record<string, unknown>)[key];
      if (IGNORED.has(key) || field === undefined || field === null) continue;
      out[key] = canonical(field);
    }
    return out;
  }
  if (typeof value === "string" && /^#[0-9a-f]{3,8}$/i.test(value)) return value.toLowerCase();
  return value;
}

/** Whether two annotations look and read the same (numbers to 1/100 pt, colours in any case). */
export function sameAnnotation(a: SharedAnnotation, b: SharedAnnotation): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

const round = (value: unknown): string => (typeof value === "number" ? value.toFixed(1) : "");

/**
 * Where an annotation sits and what it says. EmbedPDF gives an annotation without a name (/NM) a random id each time
 * a file opens. Two people opening the same file then see different ids for it, and this matches them up.
 */
export function fingerprint(annotation: SharedAnnotation): string {
  const rect = annotation.rect as { origin?: { x?: number; y?: number }; size?: { width?: number; height?: number } } | undefined;
  const contents = typeof annotation.contents === "string" ? annotation.contents : "";
  return [annotation.pageIndex, annotation.type, round(rect?.origin?.x), round(rect?.origin?.y), round(rect?.size?.width), round(rect?.size?.height), contents].join("|");
}

/** The annotations in a room, in no particular order. */
export function readShared(doc: Y.Doc): SharedAnnotation[] {
  return [...doc.getMap<SharedAnnotation>(ANNOTATIONS).values()];
}

export const isSeeded = (doc: Y.Doc): boolean => doc.getMap(META).get("seeded") === true;

/** What it takes to turn the annotations a file has into the room's set. */
export interface Plan {
  /** Room ids matched to the id the file gave the same annotation, where they differ. */
  aliases: Map<string, string>;
  create: SharedAnnotation[];
  /** The annotation as the room has it, with the file's own id. */
  update: SharedAnnotation[];
  /** The file's annotations the room does not have. */
  remove: SharedAnnotation[];
}

/** Compares the file's annotations (`local`) with the room's (`shared`): same id first, then same place and text. */
export function plan(local: readonly SharedAnnotation[], shared: readonly SharedAnnotation[], known: ReadonlyMap<string, string> = new Map()): Plan {
  const byId = new Map(local.filter(isShared).map((one) => [one.id, one]));
  const aliases = new Map<string, string>();
  const unmatched: SharedAnnotation[] = [];
  for (const entry of shared) {
    const localId = known.get(entry.id) ?? entry.id;
    if (byId.has(localId)) {
      if (localId !== entry.id) aliases.set(entry.id, localId);
    } else unmatched.push(entry);
  }
  const claimed = new Set([...shared.map((entry) => entry.id), ...aliases.values()]);
  const free = new Map<string, SharedAnnotation[]>();
  for (const one of byId.values()) {
    if (claimed.has(one.id)) continue;
    const key = fingerprint(one);
    free.set(key, [...(free.get(key) ?? []), one]);
  }
  const create: SharedAnnotation[] = [];
  for (const entry of unmatched) {
    const twin = free.get(fingerprint(entry))?.shift();
    if (twin) {
      aliases.set(entry.id, twin.id);
      claimed.add(twin.id);
    } else create.push(entry);
  }
  const update: SharedAnnotation[] = [];
  for (const entry of shared) {
    const localId = aliases.get(entry.id) ?? entry.id;
    const mine = byId.get(localId);
    if (mine && !sameAnnotation(mine, entry)) update.push({ ...entry, id: localId });
  }
  const remove = [...byId.values()].filter((one) => !claimed.has(one.id));
  return { aliases, create, update, remove };
}
