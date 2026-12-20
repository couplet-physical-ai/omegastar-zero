/**
 * The orphan sweep deletes file rows nothing names any more, then bytes no file row names, in both blob stores.
 * Uploads hold a shared lock that the sweep takes exclusively, so it never deletes bytes an upload is about to name.
 */
import { lstat, readdir, unlink } from "node:fs/promises";
import { basename, join } from "node:path";

import { type AppState, type Executor, logger } from "../../../../core/index.ts";
import { blobDir } from "../../config.ts";
import { begin, type Tx } from "../../db/index.ts";
import { hub, type Stopping } from "../../hub.ts";
import { timeout } from "../../sync.ts";

const log = logger("omz_docs::m3::attachments::orphan");

/** Advisory-lock key of the sweep: uploads hold it shared, the sweep exclusively. */
const SWEEP_LOCK = 0x0d0c_5ee9;
/** Rows and files younger than this are kept. */
export const GRACE = 3_600_000; // ms
/** How often the server sweeps. */
export const EVERY = 21_600_000; // ms

/** What one sweep deleted. */
export interface Swept {
  files: number;
  blobs: number;
  disk_files: number;
}

export const Swept = {
  default(): Swept {
    return { files: 0, blobs: 0, disk_files: 0 };
  },

  /** The `Debug` form tracing logs. */
  debug(swept: Swept): string {
    return `Swept { files: ${swept.files}, blobs: ${swept.blobs}, disk_files: ${swept.disk_files} }`;
  },
};

/** Held by an upload until it commits, so the sweep never deletes bytes the upload names. */
export async function holdShared(tx: Tx): Promise<void> {
  await tx.unsafe("SELECT pg_advisory_xact_lock_shared($1)", [SWEEP_LOCK]);
}

/**
 * Deletes file rows older than `grace` (ms) that no attachment, cover or version names, then `pg` blobs and `fs`
 * files no file row names.
 */
export async function sweep(state: AppState, grace: number): Promise<Swept> {
  const seconds = Math.min(Math.floor(grace / 1000), 4_294_967_295);
  return await begin(state, async (tx) => {
    await tx.unsafe("SELECT pg_advisory_xact_lock($1)", [SWEEP_LOCK]);
    const files = (
      await tx.unsafe(
        "DELETE FROM omz.docs_files f WHERE f.created_at < now() - make_interval(secs => $1) \
AND NOT EXISTS (SELECT 1 FROM omz.docs_page_attachments a WHERE a.blob_id = f.id) \
AND NOT EXISTS (SELECT 1 FROM omz.docs_pages p WHERE p.cover_blob_id = f.id)",
        [seconds],
      )
    ).count;
    const blobs = (
      await tx.unsafe(
        "DELETE FROM omz.docs_blobs b WHERE b.created_at < now() - make_interval(secs => $1) \
AND NOT EXISTS (SELECT 1 FROM omz.docs_files f WHERE f.sha256 = b.sha256 AND f.store = 'pg')",
        [seconds],
      )
    ).count;
    const diskFiles = await sweepDir(tx, blobDir(state.config()), grace);
    return { files, blobs, disk_files: diskFiles };
  });
}

/** The time now in ms with sub-millisecond precision, comparable to `mtimeMs`. */
function nowMs(): number {
  return performance.timeOrigin + performance.now();
}

// Files of the `fs` store (`<dir>/<first byte>/<sha256>`) older than `grace` that no `fs` file row names.
export async function sweepDir(conn: Executor, dir: string, grace: number): Promise<number> {
  let shards: string[];
  try {
    shards = await readdir(dir);
  } catch {
    return 0;
  }
  let deleted = 0;
  for (const shard of shards) {
    let entries: string[];
    try {
      entries = await readdir(join(dir, shard));
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = join(dir, shard, entry);
      let old = false;
      try {
        const age = nowMs() - (await lstat(path)).mtimeMs;
        old = age >= 0 && age >= grace;
      } catch {
        old = false;
      }
      const sum = contentName(path);
      const named = sum === null ? true : await namedOnDisk(conn, sum);
      if (old && !named) {
        try {
          await unlink(path);
          deleted += 1;
        } catch {
          // A file that cannot be removed stays for the next sweep.
        }
      }
    }
  }
  return deleted;
}

function contentName(path: string): Uint8Array | null {
  const name = basename(path);
  if (name.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(name)) {
    return null;
  }
  const bytes = Buffer.from(name, "hex");
  return bytes.length === 32 ? bytes : null;
}

async function namedOnDisk(conn: Executor, sum: Uint8Array): Promise<boolean> {
  const rows = (await conn.unsafe(
    "SELECT EXISTS (SELECT 1 FROM omz.docs_files WHERE sha256 = $1 AND store = 'fs')",
    [Buffer.from(sum)],
  )) as unknown as { exists: boolean }[];
  return rows[0]?.exists === true;
}

/** Sweeps every [`EVERY`] until the server stops. */
export function run(state: AppState): void {
  hub(state).spawn(async (stopping: Stopping) => {
    for (;;) {
      const stopped = await timeout(EVERY, stopping.wait());
      if (stopped.ok) {
        return;
      }
      try {
        const swept = await sweep(state, GRACE);
        log.info("docs: orphan sweep", { swept: Swept.debug(swept) });
      } catch (error) {
        log.warn("docs: orphan sweep failed", { error: error instanceof Error ? error.message : String(error) });
      }
    }
  });
}
