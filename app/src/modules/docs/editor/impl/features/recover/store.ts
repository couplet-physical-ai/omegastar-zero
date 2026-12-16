// Per-editor state the notice reads: text recovery could not put back. Lives in the extension's storage.
import type { Editor } from "@tiptap/core";
import { onKeptChange, readKept, writeKept } from "./kept";

export interface Unplaced {
  id: number;
  text: string;
  /** The block may hold this text already (a rewrite copied it where recovery could not prove it): it was not put back. */
  doubt: boolean;
  /** The block it belonged in: its text now, or as last seen when it is gone ("" when it held only this text). */
  where: string;
}

const WHERE_MAX = 48;

/** The start of a block's text, cut on a code point boundary. */
export function excerpt(text: string): string {
  const cps = Array.from(text.trim());
  return cps.length > WHERE_MAX ? `${cps.slice(0, WHERE_MAX - 1).join("").trimEnd()}\u2026` : cps.join("");
}

export class RecoverStore {
  items: readonly Unplaced[] = [];
  /** False when this computer could not keep the notices: they last as long as this tab. */
  kept = true;
  private key: string | null = null;
  /** Set by the notice while it is shown: moves focus into it (Mod-Alt-N). */
  focus: () => boolean = () => false;
  /** Set by the plugin: forget typing the server holds (see markSaved). */
  saved: () => void = () => {};
  private next = 1;
  private subs = new Set<() => void>();

  subscribe = (fn: () => void): (() => void) => {
    this.subs.add(fn);
    return () => void this.subs.delete(fn);
  };

  get = (): readonly Unplaced[] => this.items;

  /** Kept notices for one (person, page) key: loaded now, written on every change, other tabs' changes followed. */
  bind(key: string): () => void {
    this.key = key;
    this.items = this.union(readKept(key));
    this.emit();
    return onKeptChange(key, () => {
      this.items = this.union(readKept(key));
      this.emit();
    });
  }

  add(text: string, where: string, doubt = false): void {
    if (!text) return;
    const id = Date.now() * 1000 + (this.next++ % 1000);
    this.save([...this.base(), { id, text, doubt, where: excerpt(where) }]);
  }

  dismiss(id: number): void {
    this.save(this.base().filter((n) => n.id !== id));
  }

  /** What is kept now (another tab may have changed it), plus what this tab could not keep. */
  private base(): Unplaced[] {
    return this.key && this.kept ? this.union(readKept(this.key)) : [...this.items];
  }

  private union(kept: Unplaced[]): Unplaced[] {
    const ids = new Set(kept.map((n) => n.id));
    return this.kept ? kept : [...kept, ...this.items.filter((n) => !ids.has(n.id))];
  }

  private save(items: Unplaced[]): void {
    this.items = items;
    if (this.key) this.kept = writeKept(this.key, items);
    this.emit();
  }

  private emit(): void {
    this.subs.forEach((fn) => fn());
  }

  /** The host's signal that the server holds everything sent so far: older typing stops being tracked. */
  markSaved(): void {
    this.saved();
  }
}

export const storeOf = (editor: Editor): RecoverStore | undefined => (editor.storage as unknown as Record<string, { store?: RecoverStore }>).osRecover?.store;
