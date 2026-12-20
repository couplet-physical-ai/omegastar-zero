/**
 * The bytes behind attachments and covers.
 * A file row (`omz.docs_files`) names its content by SHA-256 and the store holding it.
 * The `pg` store keeps one `omz.docs_blobs` row per content.
 * The `fs` store keeps one file per content under `<data dir>/docs-blobs/<first byte>/<sha256>`.
 * Downloads go through the docs routes after an access check.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";

import { type AppState, type Executor, OmzError, logger, newId, query } from "../../core/index.ts";

import type { Caller } from "./caller.ts";
import { StoreKind, blobDir, blobStore } from "./config.ts";

const log = logger("omz_docs::blobs");

/** A content address (32 bytes). */
export type Sha256Sum = Uint8Array;

/** The SHA-256 of `bytes`. */
export function sha256(bytes: Uint8Array): Sha256Sum {
  return new Uint8Array(createHash("sha256").update(bytes).digest());
}

/** A blob store and where it keeps bytes. */
export class BlobStore {
  private constructor(
    readonly tag: "Pg" | "Fs",
    readonly dir: string | null,
  ) {}

  /** In the database. */
  static readonly Pg: BlobStore = new BlobStore("Pg", null);

  /** Files under `dir`. */
  static Fs(dir: string): BlobStore {
    return new BlobStore("Fs", dir);
  }

  /** The store of `kind` on this server. */
  static of(state: AppState, kind: StoreKind): BlobStore {
    return kind === StoreKind.Pg ? BlobStore.Pg : BlobStore.Fs(blobDir(state.config()));
  }

  kind(): StoreKind {
    return this.tag === "Pg" ? StoreKind.Pg : StoreKind.Fs;
  }

  /**
   * Keeps `bytes` and returns their address; storing the same bytes again changes nothing. An `fs` write lands
   * before the caller's transaction commits, so a rollback can leave an unreferenced file for the orphan sweep.
   */
  async put(conn: Executor, bytes: Uint8Array): Promise<Sha256Sum> {
    const sum = sha256(bytes);
    if (this.dir === null) {
      await query(() =>
        conn.unsafe(
          "INSERT INTO omz.docs_blobs (sha256, bytes, size_bytes) VALUES ($1, $2, $3) " +
            "ON CONFLICT (sha256) DO NOTHING",
          [Buffer.from(sum), Buffer.from(bytes), bytes.length],
        ),
      );
    } else {
      await writeOnce(pathOf(this.dir, sum), bytes);
    }
    return sum;
  }

  /** The bytes at `sum`, or null when this store does not hold them. */
  async get(conn: Executor, sum: Sha256Sum): Promise<Uint8Array | null> {
    if (this.dir === null) {
      const rows = await query(() =>
        conn.unsafe("SELECT bytes FROM omz.docs_blobs WHERE sha256 = $1", [Buffer.from(sum)]),
      );
      const row = rows[0] as unknown as { bytes: Uint8Array } | undefined;
      return row === undefined ? null : new Uint8Array(row.bytes);
    }
    const path = pathOf(this.dir, sum);
    try {
      return new Uint8Array(await readFile(path));
    } catch (source) {
      if (errorCode(source) === "ENOENT") {
        return null;
      }
      throw new FileError(path, source).toOmz();
    }
  }
}

/** A stored upload. */
export interface File {
  id: string;
  sha256: Sha256Sum;
  size_bytes: number;
  content_type: string;
  store: StoreKind;
}

/**
 * Keeps `bytes` in the configured store (`docs.blob_store`) and records a file row naming `caller`.
 * The row also names the key and the agent marker the caller came with.
 */
export async function save(
  conn: Executor,
  state: AppState,
  caller: Caller,
  contentType: string,
  bytes: Uint8Array,
): Promise<File> {
  const store = BlobStore.of(state, await blobStore(conn));
  const sum = await store.put(conn, bytes);
  const rows = await query(() =>
    conn.unsafe(
      "INSERT INTO omz.docs_files (sha256, size_bytes, content_type, store, person_id, api_key_id, via_agent) " +
        "VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id",
      [
        Buffer.from(sum),
        bytes.length,
        contentType,
        StoreKind.name(store.kind()),
        caller.personId(),
        caller.apiKeyId(),
        caller.viaAgent(),
      ],
    ),
  );
  const id = (rows[0] as unknown as { id: string }).id;
  return { id, sha256: sum, size_bytes: bytes.length, content_type: contentType, store: store.kind() };
}

/** The file row `id` and its bytes from the store it records; null for an unknown id. Check access first. */
export async function load(conn: Executor, state: AppState, id: string): Promise<[File, Uint8Array] | null> {
  const rows = await query(() =>
    conn.unsafe("SELECT sha256, size_bytes, content_type, store FROM omz.docs_files WHERE id = $1", [id]),
  );
  const row = rows[0] as unknown as
    | { sha256: Uint8Array; size_bytes: number; content_type: string; store: string }
    | undefined;
  if (row === undefined) {
    return null;
  }
  const kind = StoreKind.parse(row.store);
  if (row.sha256.length !== 32 || kind === null) {
    throw missing(id);
  }
  const sum = new Uint8Array(row.sha256);
  const bytes = await BlobStore.of(state, kind).get(conn, sum);
  if (bytes === null) {
    throw missing(id);
  }
  const file: File = {
    id,
    sha256: sum,
    size_bytes: Number(row.size_bytes),
    content_type: row.content_type,
    store: kind,
  };
  return [file, bytes];
}

/** `<dir>/<first byte, 2 hex digits>/<sha256 in hex>`. */
export function pathOf(dir: string, sum: Sha256Sum): string {
  const first = (sum[0] ?? 0).toString(16).padStart(2, "0");
  return join(join(dir, first), Buffer.from(sum).toString("hex"));
}

// `Path::join` with a relative name.
function join(dir: string, name: string): string {
  if (dir === "") {
    return name;
  }
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

// `Path::parent`: the path without its last component (itself when it has none).
function parent(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const at = trimmed.lastIndexOf("/");
  if (at < 0) {
    return trimmed === "" ? path : "";
  }
  return at === 0 ? "/" : trimmed.slice(0, at);
}

// Written to a temporary name and renamed, so a reader never sees half a file.
async function writeOnce(path: string, bytes: Uint8Array): Promise<void> {
  if (await tryExists(path)) {
    return;
  }
  const dir = parent(path);
  try {
    await mkdir(dir, { recursive: true });
  } catch (source) {
    throw new FileError(dir, source).toOmz();
  }
  const partial = `${path}.partial-${newId()}`;
  try {
    await writeFile(partial, bytes);
  } catch (source) {
    throw new FileError(partial, source).toOmz();
  }
  try {
    await rename(partial, path);
  } catch (source) {
    throw new FileError(path, source).toOmz();
  }
}

// `tokio::fs::try_exists`: false only for "not found"; any other failure (not a directory, no permission) is one.
async function tryExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (source) {
    if (errorCode(source) === "ENOENT") {
      return false;
    }
    throw new FileError(path, source).toOmz();
  }
}

/** The `fs` blob store cannot read or write one of its files. */
export class FileError extends Error {
  constructor(
    readonly path: string,
    readonly source: unknown,
  ) {
    super(`cannot read or write ${path}`);
    this.name = "FileError";
  }

  /** `impl From<FileError> for omz_core::Error`. */
  toOmz(): OmzError {
    const source = ioError(this.source);
    log.error("docs: blob store file access failed", { error: this.message, source });
    return OmzError.domain(
      500,
      "docs_blob_store_failed",
      `${this.message}: ${source}`,
      "Check that the server can write its data directory (docs-blobs), then retry.",
    );
  }
}

function missing(id: string): OmzError {
  log.error("docs: a file row names bytes its store does not hold", { id });
  return OmzError.domain(
    500,
    "docs_blob_missing",
    "the bytes of this file are missing from its store",
    "Restore the docs file store (the database, or docs-blobs with the fs store) from backup.",
  );
}

function errorCode(e: unknown): string | undefined {
  if (typeof e !== "object" || e === null) {
    return undefined;
  }
  const code = (e as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/** An fs error's text: Node's message (it carries the errno code and the path). */
function ioError(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
