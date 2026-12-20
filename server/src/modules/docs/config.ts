/** Docs settings, kept in the server's settings table. */
import { z } from "zod";

import { type Config, type Executor, OmzError, fromValue, settings } from "../../core/index.ts";

/**
 * Where new uploads keep their bytes: the platform setting `docs.blob_store`, `"pg"` (the default) or `"fs"`,
 * stored under this key.
 */
export const BLOB_STORE = "platform.docs.blob_store";

/**
 * A blob store (`DocsBlobStore`, serialized lowercase). Each file records the one holding it, so changing
 * [`BLOB_STORE`] keeps older files readable.
 */
export type StoreKind = "pg" | "fs";

export const StoreKind = {
  /** In the database (`omz.docs_blobs`): backed up with it, nothing to configure. */
  Pg: "pg",
  /** Files under [`blobDir`], for big installs; add the directory to the backup set. */
  Fs: "fs",

  /** `StoreKind::default()`: the database. */
  default(): StoreKind {
    return "pg";
  },

  name(kind: StoreKind): string {
    return kind;
  },

  /** The store a `docs_files.store` value names. */
  parse(name: string): StoreKind | null {
    return (["pg", "fs"] as const).find((kind) => StoreKind.name(kind) === name) ?? null;
  },
} as const;

/** The store new uploads go to, from [`BLOB_STORE`]. */
export async function blobStore(conn: Executor): Promise<StoreKind> {
  const name = await settings.get<string>(conn, BLOB_STORE, asString);
  if (name === undefined) return StoreKind.default();
  const kind = StoreKind.parse(name);
  if (kind === null) {
    throw OmzError.domain(
      500,
      "docs_blob_store_unknown",
      `the docs.blob_store setting names no blob store: ${name}`,
      'Set the docs.blob_store platform setting to "pg" or "fs" (PUT /api/v1/platform/settings/docs.blob_store).',
    );
  }
  return kind;
}

// `serde_json::from_value::<String>`: anything but a JSON string fails (a 500 `internal_error`).
function asString(value: unknown): string {
  return fromValue(z.string(), value);
}

/** The directory of the `fs` blob store: `docs-blobs` in the server's data directory. */
export function blobDir(config: Config): string {
  return joinPath(config.dataDir, "docs-blobs");
}

// `PathBuf::join` with a relative name: one separator between, none added after a trailing one.
function joinPath(dir: string, name: string): string {
  if (dir === "") return name;
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}
