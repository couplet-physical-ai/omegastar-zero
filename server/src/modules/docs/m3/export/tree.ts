/**
 * The subtree `.zip`: one `<slug>-<short id>/index.<ext>` per visible page, nested like the tree. A hidden page's
 * subtree is left out (not lifted).
 */

import { type AppState, arr, type Executor, logger, OmzError, runBlocking, uuidSimple } from "../../../../core/index.ts";

import type { Caller } from "../../caller.ts";
import { pageNotFound } from "../../error.ts";
import {
  type Deflated,
  DUPLICATE_NAME,
  type ReadPage,
  type Rendered,
  tasks as xtasks,
  zipFiles,
} from "../../blocking_export.ts";
import { INLINE_BYTES, pooled, rawRows, sizeOf } from "../../offload.ts";
import { visibleTitlesOf } from "../../versions.ts";
import { type Exported, MAX_PAGES, MAX_ZIP_BYTES, tooLarge } from "./index.ts";
import * as render from "./render.ts";
import { Page } from "./render.ts";

const log = logger("omz_docs::m3::export::tree");

/** Recursive tree reads stop here; reaching it means a cycle or a tree deeper than moves allow. */
const MAX_DEPTH = 100;
/** Pages read and rendered at a time. */
const CHUNK = 16;
const SHORT_ID = 8;

/** The zip being written, each page's folder and how pages are written. */
interface Out {
  writer: ExportZip;
  dirs: Map<string, string>;
  kind: Page;
}

export interface Node {
  id: string;
  parent_id: string | null;
  title: string;
  bad: boolean;
}

interface Row {
  id: string;
  title: string;
  width: string;
  /** The column's bytes, parsed in the pool */
  content_json: Uint8Array;
  /** The column's bytes, parsed in the pool */
  damage: Uint8Array;
}

const VISIBLE =
  "JOIN omz.docs_spaces s ON s.id = p.space_id " +
  "LEFT JOIN omz.docs_acl_levels($2) m ON m.acl_id = p.acl_id " +
  "LEFT JOIN omz.docs_acl_levels($2) sl ON sl.acl_id = s.acl_id " +
  "WHERE p.deleted_at IS NULL AND s.deleted_at IS NULL AND (s.shared OR s.owner_id = $4) " +
  "AND ($3 OR m.level IS NOT NULL OR sl.level = 4)";

/**
 * Exports the visible subtree rooted at `root` as a `.zip` archive.
 * An abort signal stops work after the client disconnects.
 */
export async function zip(
  state: AppState,
  caller: Caller,
  root: string,
  kind: Page,
  signal?: AbortSignal,
): Promise<Exported> {
  const nodes = await walk(state, caller, root);
  signal?.throwIfAborted();
  const first = nodes[0];
  if (first === undefined) {
    throw pageNotFound();
  }
  const rootTitle = first.title;
  const out: Out = { writer: new ExportZip(), dirs: dirs(nodes), kind };
  let cut = false;
  for (let i = 0; i < nodes.length; i += CHUNK) {
    cut = (await writeChunk(state, caller, out, nodes.slice(i, i + CHUNK), signal)) || cut;
  }
  let bytes: Uint8Array;
  try {
    bytes = await out.writer.finish(signal);
  } catch (error) {
    if (signal?.aborted === true) {
      throw error;
    }
    throw zipError(error);
  }
  // The cap uses the cursor length after each page (`written()`). It excludes the central directory and the last
  // entry's buffered tail.
  return {
    filename: `${render.slug(rootTitle)}.zip`,
    content_type: "application/zip",
    bytes,
    cut,
  };
}

async function walk(state: AppState, caller: Caller, root: string): Promise<Node[]> {
  const rows = (await state.db().sql.unsafe(
    "WITH RECURSIVE down AS ( " +
      `SELECT p.id, p.parent_id, p.position, p.title, 0 AS depth FROM omz.docs_pages p ${VISIBLE} AND p.id = $1 ` +
      "UNION ALL " +
      "SELECT p.id, p.parent_id, p.position, p.title, down.depth + 1 FROM omz.docs_pages p " +
      `JOIN down ON p.parent_id = down.id ${VISIBLE} AND down.depth < $5 ` +
      ") CYCLE id SET is_cycle USING path " +
      "SELECT id, parent_id, title, (is_cycle OR depth >= $5) AS bad FROM down " +
      "ORDER BY (is_cycle OR depth >= $5) DESC, depth, position, id LIMIT $6",
    [root, [...caller.keys()], caller.superAdmin(), caller.personId(), MAX_DEPTH, MAX_PAGES + 1],
  )) as unknown as Node[];
  const nodes = rows.map((row) => ({ id: row.id, parent_id: row.parent_id, title: row.title, bad: row.bad }));
  if (nodes[0]?.bad === true) {
    log.error("docs: export walk reached the depth bound", { root, max: MAX_DEPTH });
    throw OmzError.domain(
      500,
      "docs_tree_inconsistent",
      "this page sits in a tree deeper than the server allows",
      "Ask an admin to move the page higher in the tree; the server logged the page id.",
    );
  }
  if (nodes.length > MAX_PAGES) {
    throw tooLarge(`an export holds at most ${MAX_PAGES} pages; this tree has more`);
  }
  return nodes;
}

/** Each page's folder: its parent's folder plus `<slug>-<last 8 hex of its id>` (rows come parents first). */
export function dirs(nodes: readonly Node[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const node of nodes) {
    const simple = uuidSimple(node.id);
    const short = simple.slice(Math.max(simple.length - SHORT_ID, 0));
    const own = `${render.slug(node.title)}-${short}`;
    const parent = node.parent_id === null ? undefined : out.get(node.parent_id);
    out.set(node.id, parent === undefined ? own : `${parent}/${own}`);
  }
  return out;
}

/** Renders one chunk into the zip; true when one of its pages was cut at the read budget. */
async function writeChunk(
  state: AppState,
  caller: Caller,
  out: Out,
  chunk: readonly Node[],
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  const ids = chunk.map((node) => node.id);
  const conn = await state.db().sql.reserve();
  try {
    // `content_json` and `damage` stay as bytes until `exportRead` parses and renders each page in the blocking pool.
    // Rendering a 16-page chunk on the event loop could block other requests for seconds.
    const rows = (await rawRows(
      conn.unsafe(
        `SELECT p.id, p.title, p.width, p.content_json, p.damage FROM omz.docs_pages p ${VISIBLE} AND p.id = ANY($1)`,
        [arr(ids, "uuid"), [...caller.keys()], caller.superAdmin(), caller.personId()],
      ),
      ["content_json", "damage"],
    )) as unknown as Row[];
    const byId = new Map<string, Row>();
    for (const row of rows) {
      byId.set(row.id, row);
    }
    let cut = false;
    for (const id of ids) {
      const row = byId.get(id);
      byId.delete(id);
      const dir = out.dirs.get(id);
      if (row === undefined || dir === undefined) {
        continue;
      }
      const file = await renderPage(conn as unknown as Executor, caller, out.kind, row, signal);
      add(out.writer, `${dir}/index.${Page.ext(out.kind)}`, file);
      cut = cut || file.cut;
    }
    return cut;
  } finally {
    conn.release();
  }
}

/** One page's `.zip` entry, parsed, rendered and deflated in the blocking pool; titles read on `conn` between. */
async function renderPage(
  conn: Executor,
  caller: Caller,
  kind: Page,
  row: Row,
  signal: AbortSignal | undefined,
): Promise<Rendered> {
  const page: ReadPage = {
    kind,
    id: row.id,
    title: row.title,
    width: row.width,
    content: row.content_json,
    damage: row.damage,
    deflate: true,
  };
  const read = await pooled(xtasks, "exportRead", sizeOf(row.content_json, row.damage), page, { signal });
  if ("done" in read) {
    signal?.throwIfAborted();
    return read.done;
  }
  const titles = await visibleTitlesOf(conn, caller, read.linked.page_ids);
  signal?.throwIfAborted();
  const { doc, cut } = read.linked;
  const args = { kind, id: row.id, title: row.title, width: row.width, doc, cut, titles, deflate: true };
  return pooled(xtasks, "exportRender", doc.length, args, { signal });
}

function add(writer: ExportZip, name: string, file: Deflated): void {
  try {
    writer.add(name, file);
  } catch (error) {
    throw zipError(error);
  }
  withinCap(writer.written());
}

/** Refuses an export of more than [`MAX_ZIP_BYTES`] bytes (413 `docs_too_large`). */
export function withinCap(written: number): void {
  if (written > MAX_ZIP_BYTES) {
    throw tooLarge(`the export is larger than ${MAX_ZIP_BYTES >> 20} MiB`);
  }
}

function zipError(error: unknown): OmzError {
  return OmzError.domain(
    500,
    "docs_export_failed",
    `the export zip could not be written: ${error instanceof Error ? error.message : String(error)}`,
    "Retry; if it keeps failing, export a smaller part of the tree.",
  );
}

// Each page's deflate stream comes from the worker pool at zlib's default level. The writer retains compressed
// streams and counts cursor bytes after each entry. Small archives finish inline. Larger ones use a worker task.
// That task inflates the streams and writes local ZIP headers with CRC-32 and sizes, without data descriptors.
//

/** flate2's `zio::Writer` output buffer: up to this much of an entry's deflate stream is not in the cursor yet. */
const FLATE2_BUFFER = 32 * 1024;
const LOCAL_HEADER = 30;

/** An export `.zip` being built: the entries' deflate streams, in order. */
export class ExportZip {
  private readonly files: [string, Uint8Array][] = [];
  private readonly names = new Set<string>();
  /** The texts' bytes together: where the archive is written (inline when small, as `pooled` decides) */
  private size = 0;
  /** Bytes of the finished entries: local header, name, deflate stream */
  private finished = 0;
  /** The last entry's bytes once finished */
  private last = 0;
  /** What the last entry had put in Rust's cursor when `add` checked it */
  private flushed = 0;

  /** Adds an entry from its deflate stream. A name already in the archive fails, as v0.2.5 did. */
  add(name: string, file: Deflated): void {
    if (this.names.has(name)) {
      throw new Error(DUPLICATE_NAME);
    }
    this.names.add(name);
    this.files.push([name, file.bytes]);
    this.size += file.size;
    const header = LOCAL_HEADER + Buffer.byteLength(name, "utf8");
    this.finished += this.last;
    this.last = header + file.bytes.length;
    this.flushed = header + Math.max(file.bytes.length - FLATE2_BUFFER, 0);
  }

  /**
   * Cursor bytes after the last `add`: finished entries, the open entry's local header, and its flushed deflate data.
   * The writer can keep up to 32 KiB of output buffered until the entry finishes.
   */
  written(): number {
    return this.finished + this.flushed;
  }

  /**
   * The whole archive, written in the blocking pool (on the event loop when the texts are small); the streams
   * move to the pool, so the writer is spent afterwards.
   */
  async finish(signal?: AbortSignal): Promise<Uint8Array> {
    const args = { files: this.files };
    if (this.size <= INLINE_BYTES) {
      signal?.throwIfAborted();
      return zipFiles(args);
    }
    const transfer = new Set<ArrayBuffer>();
    for (const entry of this.files) {
      const bytes = entry[1];
      if (!(bytes.buffer instanceof ArrayBuffer) || bytes.byteLength !== bytes.buffer.byteLength) {
        // A view into a larger or shared buffer: its own copy moves instead.
        entry[1] = bytes.slice();
      }
      transfer.add(entry[1].buffer as ArrayBuffer);
    }
    return runBlocking<Uint8Array>("docs.exportZip", args, { signal, transfer: [...transfer] });
  }
}
