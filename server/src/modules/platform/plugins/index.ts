//
// Plugins: Module Federation remotes registered by URL, or built bundles stored in the database and served
// at `/plugins/<id>/<path>`, each turned on for an audience.

import { Buffer } from "node:buffer";

import type { z } from "zod";

import { type Actor, type AppState, type Executor, OmzError } from "../../../core/index.ts";
import { type Audience, AudienceSchema, audienceReaches, viewerOf } from "../audience.ts";
import { fromJson, type Manifest, ManifestSchema, type PluginInput } from "./model.ts";

export * from "./hosted.ts";

function lowerOrDigit(c: string): boolean {
  return (c >= "a" && c <= "z") || (c >= "0" && c <= "9");
}

/** `^[a-z0-9]+(\.[a-z0-9][a-z0-9-]{0,40}){1,3}$`, for example `acme.board`. */
export function isPluginId(id: string): boolean {
  const [head = "", ...tail] = id.split(".");
  const headOk = head !== "" && [...head].every(lowerOrDigit);
  const tailOk = tail.every((part) => {
    const chars = [...part];
    const first = chars[0];
    return (
      first !== undefined &&
      lowerOrDigit(first) &&
      Buffer.byteLength(part, "utf8") <= 41 &&
      chars.slice(1).every((c) => lowerOrDigit(c) || c === "-")
    );
  });
  return headOk && tail.length >= 1 && tail.length <= 3 && tailOk;
}

/** The Module Federation container name a plugin gets when its manifest names none. */
export function defaultRemoteName(id: string): string {
  return id.replace(/[.-]/g, "_");
}

/** Where a client loads a version's remote entry from. */
export function entryUrl(id: string, digest: string, url: string | null, manifest: Manifest): string {
  if (url != null) return url;
  const entry = manifest.remote?.entry ?? "remoteEntry.js";
  const short = [...digest].slice(0, 12).join("");
  return `/plugins/${id}/${entry}?v=${short}`;
}

/**
 * Reads a `jsonb` column as `Json<T>` with serde over the stored JSON; see [`fromJson`].
 * A value that does not fit produces sqlx's decode error:
 * `error occurred while decoding column "<name>": <serde_json's text>`.
 */
export function decodeStored<S extends z.ZodType>(column: string, schema: S, value: unknown): z.output<S> {
  try {
    return fromJson(schema, value);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw OmzError.db(new Error(`error occurred while decoding column "${column}": ${reason}`));
  }
}

/** The enabled plugins with a current version whose audience reaches `actor`, as layout inputs. */
export async function inputsFor(state: AppState, conn: Executor, actor: Actor): Promise<PluginInput[]> {
  let raw;
  try {
    raw = await conn.unsafe(
      "SELECT p.id, p.audience, v.version, v.digest, v.url, v.manifest FROM omz.platform_plugins p " +
        "JOIN omz.platform_plugin_versions v ON v.plugin_id = p.id AND v.version = p.current_version " +
        "WHERE p.enabled ORDER BY p.id",
    );
  } catch (error) {
    throw OmzError.from(error);
  }
  const rows = raw.map((r) => ({
    id: r["id"] as string,
    audience: decodeStored("audience", AudienceSchema, r["audience"]) as Audience,
    version: r["version"] as string,
    digest: r["digest"] as string,
    url: (r["url"] ?? null) as string | null,
    manifest: decodeStored("manifest", ManifestSchema, r["manifest"]) as Manifest,
  }));
  const viewer = await viewerOf(
    state,
    actor,
    rows.map((r) => r.audience),
  );
  return rows
    .filter((r) => audienceReaches(r.audience, viewer) && r.manifest.requires.every((p) => actor.can(p)))
    .map((r) => ({
      id: r.id,
      version: r.version,
      digest: r.digest,
      remote: {
        name: r.manifest.remote?.name ?? defaultRemoteName(r.id),
        entry: entryUrl(r.id, r.digest, r.url, r.manifest),
      },
      exposes: r.manifest.exposes,
      contributes: r.manifest.contributes,
      settings: {},
      status: "installed" as const,
    }));
}
