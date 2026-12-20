// What the reader reports beside the document: unreadable, lossy and unknown content, the cut, and the nearest
// readable block holding each of them.
import * as Y from "yjs";
import { cmpStr } from "../../json.ts";
import type { JsonObject } from "../../json.ts";
import { schema } from "../../schema.ts";
import { MAX_DEPTH, MAX_NODES, MAX_TEXT } from "../../limits.ts";
import { UnknownElement, pathHandle, unreadableReason } from "../damage.ts";
import { isInline } from "../read.ts";
import type { Reader } from "../read.ts";
import type { XmlOut } from "../values.ts";
import { getAttribute, outToJson } from "../values.ts";

/**
 * Completes a reader. If the budget omitted content, records the block as unreadable and its handle as `Damage.cut`.
 * Then settles every holder. The handle is the block id or `<tag>@<path>`.
 */
export function readerFinish(r: Reader): void {
  const left = r.cut.left;
  r.cut.left = undefined;
  if (left !== undefined) {
    const id = left.y instanceof Y.XmlElement && left.block ? pastLimits(r, left.y) : undefined;
    const handle = id ?? pathHandle(tagOf(left.y), left.path);
    if (left.holder !== undefined) r.damage.holders.set(handle, left.holder);
    r.damage.cut = handle;
  }
  settleHolders(r);
}

function pastLimits(r: Reader, el: Y.XmlElement): string | undefined {
  const reason = `\`${el.nodeName}\` past the page limits (${MAX_NODES} nodes, ${MAX_TEXT} bytes of text)`;
  return leftOutBlock(r, el, reason);
}

/** `Reader::hold`: notes the nearest enclosing read block (none at the page level) as the holder of `handle`. */
export function readerHold(r: Reader, handle: string): void {
  const id = r.stack[r.stack.length - 1];
  if (id !== undefined) r.damage.holders.set(handle, id);
}

/** A holder the read left out after all (unreadable, or the cut ran through it) gives way to its own holder. */
function settleHolders(r: Reader): void {
  // Rust walks the `BTreeMap` keys in order, and a settled entry is read by the ones after it.
  const handles = [...r.damage.holders.keys()].toSorted(cmpStr);
  for (const handle of handles) {
    let holder = r.damage.holders.get(handle);
    for (let k = 0; k <= MAX_DEPTH; k++) {
      if (holder === undefined) break;
      const up = holderOfUnread(r, holder);
      if (up === undefined) break;
      holder = up.up;
    }
    if (holder !== undefined) r.damage.holders.set(handle, holder);
    else r.damage.holders.delete(handle);
  }
}

/**
 * For a block the read left out, its own holder (`{ up: undefined }`: the page); `undefined` for a block read as
 * itself (Rust `Option<Option<String>>`).
 */
function holderOfUnread(r: Reader, id: string): { up: string | undefined } | undefined {
  if (r.cut.gone.has(id)) return { up: r.cut.gone.get(id) };
  return r.damage.unreadable.has(id) ? { up: r.damage.holders.get(id) } : undefined;
}

/** `Reader::too_deep`: a block nested at or below `MAX_DEPTH`, left out, reported under its id (or its enclosing block's). */
export function readerTooDeep(r: Reader, el: Y.XmlElement): void {
  const id = leftOutBlock(r, el, `\`${el.nodeName}\` nested deeper than ${MAX_DEPTH} levels`);
  if (id !== undefined) readerHold(r, id);
}

/** Reports a left-out block under its id (returned), or as lossy in its enclosing block when it has none. */
function leftOutBlock(r: Reader, el: Y.XmlElement, reason: string): string | undefined {
  r.damage.elements += 1;
  if (!schema().hasBlockId(el.nodeName)) {
    readerLossy(r, reason);
    return undefined;
  }
  const stored = outToJson(getAttribute(el, "blockId"));
  const id = r.blockId(el, stored);
  r.damage.unreadable.set(id, reason);
  return id;
}

/** `Reader::unknown`: an element of a node type this schema does not know, skipped (as the editor does) and reported. */
export function readerUnknown(r: Reader, el: Y.XmlElement, index: number): void {
  const tag = el.nodeName;
  const v = outToJson(getAttribute(el, "blockId"));
  const id = typeof v === "string" ? v : undefined;
  const path = [...r.path, index];
  readerLossy(r, `unknown \`${tag}\` element`);
  r.damage.elements += 1;
  const element = UnknownElement.new(tag, id, path, r.stack[r.stack.length - 1]);
  readerHold(r, element.handle);
  r.damage.unknown.push(element);
}

/** `Reader::note_unreadable`: a block that cannot be read under its own id; an inline atom under its enclosing block. */
export function readerNoteUnreadable(r: Reader, kind: string, attrs: JsonObject, id: string | undefined): void {
  const reason = unreadableReason(kind, attrs);
  if (reason === undefined) return;
  r.damage.elements += 1;
  if (id !== undefined && !isInline(kind)) {
    r.damage.unreadable.set(id, reason);
    readerHold(r, id);
  } else {
    readerLossy(r, reason);
  }
}

/** `Reader::lossy`: the first lossy reason of the enclosing block. */
export function readerLossy(r: Reader, reason: string): void {
  const id = r.stack[r.stack.length - 1];
  if (id !== undefined && !r.damage.lossy.has(id)) r.damage.lossy.set(id, reason);
}

function tagOf(y: XmlOut): string {
  return y instanceof Y.XmlElement ? y.nodeName : "#text";
}
