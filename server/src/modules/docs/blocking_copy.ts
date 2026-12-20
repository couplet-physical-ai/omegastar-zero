/**
 * The blocking-pool task of a page copy (`copy.rs` read, remapped and prepared every copied page on tokio's
 * multi-thread runtime). Registered in `blocking.ts` as `docs.<name>`. Pure imports only.
 */

import { F64, jsonText, parseJsonBytes } from "../../core/worker.ts";
import { type Doc, type Json, validate } from "../../lib/docmodel/index.ts";

import { lenient, prepareText } from "./pages_prepare.ts";

/** `doc` pointing its `attachmentId`s at the copy's attachments. */
export function remapped(doc: Doc, remap: Map<string, string>): Doc {
  if (remap.size === 0) {
    return doc;
  }
  // `to_json` is a fresh deep copy (F64 floats kept), so rewriting it in place leaves `doc` as it is.
  const value: unknown = doc.toJson();
  attachmentIds(value, remap);
  try {
    return validate(value as Json);
  } catch {
    return doc;
  }
}

/** Rewrites every `attachmentId` string in `v` that `map` names, in place. */
export function attachmentIds(v: unknown, map: Map<string, string>): void {
  if (Array.isArray(v)) {
    for (const x of v) {
      attachmentIds(x, map);
    }
    return;
  }
  // Numbers (an F64 float or a raw big integer is an object too) hold no ids.
  if (typeof v === "object" && v !== null && !(v instanceof F64) && !JSON.isRawJSON(v)) {
    const o = v as Record<string, unknown>;
    const s = Object.hasOwn(o, "attachmentId") ? o["attachmentId"] : undefined;
    if (typeof s === "string") {
      const next = map.get(s);
      if (next !== undefined) {
        o["attachmentId"] = next;
      }
    }
    for (const x of Object.values(o)) {
      attachmentIds(x, map);
    }
  }
}

/** One copied page: its stored `content_json` bytes and the attachment ids the copy gives new ones. */
export interface CopyPageIn {
  content: Uint8Array;
  remap: Map<string, string>;
}

/** The copy's stored columns (JSON as core's text). */
export interface CopyPageOut {
  json: string;
  text: string;
  outline: string;
}

/** Tasks by name (`runBlocking("docs.<name>", args)`). */
export const tasks = {
  /** `prepare(remapped(lenient(content), remap))`. */
  copyPage(args: CopyPageIn): CopyPageOut {
    const doc = remapped(lenient(parseJsonBytes(args.content)), args.remap);
    const p = prepareText(doc);
    return { json: p.json, text: p.text, outline: jsonText(p.outline) };
  },
};
