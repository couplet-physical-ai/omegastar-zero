/**
 * Export tasks parse, render, and deflate pages, then assemble `.zip` archives.
 * They run in the blocking pool and register in `blocking.ts` as `docs.<name>`.
 *
 * Each pool worker loads this file, so imports must stay pure. A page arrives as stored column bytes and returns as
 * bytes, with one copy across threads. Small pages also run inline without `withTransfer`. Single-file exports return
 * UTF-8 text; zip entries return deflate streams with CRC-32 values. The archive task [`tasks.exportZip`] transfers
 * its buffers both ways.
 */

import { deflateRawSync, inflateRawSync } from "node:zlib";

import { type ZipOptions, type Zippable, zipSync } from "fflate";

import { parseJsonBytes, withTransfer } from "../../core/worker.ts";
import { refs } from "../../lib/docmodel/index.ts";

import { docFromWire, docWire } from "./doc_wire.ts";
import * as render from "./m3/export/render.ts";
import { type Page, Source, widthOf } from "./m3/export/render.ts";

/** flate2's `Compression::default()`, the level the `zip` crate deflates with. */
export const DEFLATE_LEVEL = 6;

/** One page to export, as read from `omz.docs_pages`. */
export interface ReadPage {
  kind: Page;
  id: string;
  title: string;
  width: string;
  /** `content_json`'s bytes */
  content: Uint8Array;
  /** `damage`'s bytes */
  damage: Uint8Array;
  /** A `.zip` entry (deflated) rather than a single file */
  deflate: boolean;
}

/** A page parsed, whose links need the titles the reader may see before it renders. */
export interface Linked {
  doc: Uint8Array;
  page_ids: string[];
  cut: boolean;
}

/** The second half: the linked titles are known. */
export interface RenderPage {
  kind: Page;
  id: string;
  title: string;
  width: string;
  /** The document ([`docWire`]) */
  doc: Uint8Array;
  cut: boolean;
  titles: Record<string, unknown>;
  deflate: boolean;
}

/** A `.zip` entry's deflate stream, with its text's length and CRC-32. */
export interface Deflated {
  bytes: Uint8Array;
  size: number;
  crc: number;
}

/** One page's file: the bytes (text, or its deflate stream), the text's length and CRC-32, and the cut flag. */
export interface Rendered extends Deflated {
  cut: boolean;
}

/** `text` deflated as the `zip` crate's entry writer deflates it (raw deflate, flate2's default level). */
export function deflated(text: Uint8Array): Deflated {
  return {
    bytes: new Uint8Array(deflateRawSync(text, { level: DEFLATE_LEVEL })),
    size: text.length,
    crc: Bun.hash.crc32(text) >>> 0,
  };
}

// Archives use the zip crate's default layout: Unix version 2.0, Deflated, the DOS epoch, and mode 0644.
// Non-ASCII names set the UTF-8 flag. Local headers include CRC-32 and sizes without a data descriptor.
// Each archive ends with a central directory and an end record.

/** The `zipSync` options of an export entry. */
export const ZIP_OPTIONS: ZipOptions = {
  level: DEFLATE_LEVEL,
  /** 1980-01-01 00:00, local time: fflate writes DOS date 0x0021 and time 0, the crate's default. */
  mtime: new Date(1980, 0, 1, 0, 0, 0),
  /** Unix */
  os: 3,
  /** `-rw-r--r--` regular file, in the high 16 bits. */
  attrs: 0o100644 * 0x10000,
};

/** The refusal of a name already in the archive (the export never builds one; v0.2.5 refused it too). */
export const DUPLICATE_NAME = "duplicate file name in the export archive";

/** An export's files, in archive order: each entry's name and its deflate stream ([`deflated`]). */
export interface ZipFiles {
  files: [string, Uint8Array][];
}

/**
 * Inflates each entry, then writes the archive in one `fflate.zipSync` call. Every local header carries its CRC-32
 * and sizes without a data descriptor. Names contain a `/` and an extension, so object insertion order preserves
 * the archive order.
 */
export function zipFiles(args: ZipFiles): Uint8Array<ArrayBuffer> {
  const data: Zippable = Object.create(null) as Zippable;
  for (const [name, stream] of args.files) {
    if (Object.hasOwn(data, name)) {
      throw new Error(DUPLICATE_NAME);
    }
    data[name] = inflateRawSync(stream);
  }
  return zipSync(data, ZIP_OPTIONS);
}

function file(kind: Page, src: Source, titles: Record<string, unknown>, deflate: boolean): Rendered {
  const text = new TextEncoder().encode(render.page(kind, src, titles));
  return deflate ? { ...deflated(text), cut: src.cut } : { bytes: text, size: text.length, crc: 0, cut: src.cut };
}

/** Tasks by name (`runBlocking("docs.<name>", args)`). */
export const tasks = {
  /** `Source::new` and the page ids it links to; rendered at once when it links none. */
  exportRead(args: ReadPage): { done: Rendered } | { linked: Linked } {
    const src = Source.new(
      args.id,
      args.title,
      args.width,
      parseJsonBytes(args.content) as never,
      parseJsonBytes(args.damage),
    );
    const pageIds = [...refs(src.doc).pageIds];
    if (pageIds.length === 0) {
      return { done: file(args.kind, src, {}, args.deflate) };
    }
    return { linked: { doc: docWire(src.doc), page_ids: pageIds, cut: src.cut } };
  },
  /** `render::page` with the titles, as a file. */
  exportRender(args: RenderPage): Rendered {
    const src = new Source(args.id, args.title, widthOf(args.width), docFromWire(args.doc), args.cut);
    return file(args.kind, src, args.titles, args.deflate);
  },
  /** [`zipFiles`]; the streams arrive moved, the archive goes back moved. */
  exportZip(args: ZipFiles): Uint8Array {
    const out = zipFiles(args);
    return withTransfer(out, [out.buffer]);
  },
};
