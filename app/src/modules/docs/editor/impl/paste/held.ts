// Pasted images we cannot load as they are (data:, file:, http:…). clean.ts swaps each for an image whose alt is a
// one-time token; the media plugin (media/pasted.ts) removes it in the same transaction and uploads or leaves a note.
export type HeldKind = "data" | "local" | "blocked";

export interface Held {
  src: string;
  kind: HeldKind;
}

const PREFIX = "os-paste-image:";
const DATA_IMAGE = /^data:image\/(png|jpeg|gif|webp);base64,/i;
const LOCAL = /^(file|cid|blob):/i;

let seq = 0;
let batch = new Map<string, Held>();
let files: File[] = [];

/** data: = bytes we can upload; local = the clipboard's own file (Word); blocked = an address we never fetch. */
export function heldKind(src: string): HeldKind {
  if (DATA_IMAGE.test(src)) return "data";
  return !src || LOCAL.test(src) ? "local" : "blocked";
}

/** A new paste is being cleaned: earlier tokens and files are dropped (they never reached the page). */
export function newBatch(): void {
  batch = new Map();
  files = [];
}

export function hold(src: string): string {
  seq += 1;
  const token = `${PREFIX}${seq}`;
  batch.set(token, { src, kind: heldKind(src) });
  return token;
}

export const isHeldAlt = (alt: unknown): alt is string => typeof alt === "string" && alt.startsWith(PREFIX);
export const anyHeld = (): boolean => batch.size > 0;

/** Read without taking: a state may be applied more than once; the batch is dropped once its paste is handled. */
export const peek = (token: string): Held | null => batch.get(token) ?? null;

/** The clipboard's image files, for the clipboard-local images of the paste just cleaned (Word). */
export function attachFiles(list: File[]): void {
  if ([...batch.values()].some((h) => h.kind === "local")) files = list.filter((f) => f.type.startsWith("image/"));
}

export const heldFiles = (): File[] => files;
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
