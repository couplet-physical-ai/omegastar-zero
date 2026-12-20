//
// Plugins the server registers itself for modules it hosts, such as a service module's UI.
// Errors are thrown (`OmzError`), as the Rust `Result` carried them.

import { createHash } from "node:crypto";

import { type AppState, jsonParam, ModuleState, OmzError } from "../../../core/index.ts";
import { type Audience, serializeAudience } from "../audience.ts";
import { type Manifest, manifestJson, serializeManifest } from "./model.ts";

/** A plugin whose remote entry a hosted module serves. */
export interface HostedPlugin {
  /** A plugin id such as `service.hello`. */
  id: string;
  name: string;
  description: string;
  /** Where clients load the remote entry, such as `/modules/hello/ui/remoteEntry.js?v=1.0.0`. */
  entry: string;
  version: string;
  manifest: Manifest;
  audience: Audience;
}

/** Registers `plugin` with `entry` as its current version, replacing a version of the same name, and turns it on. */
export async function registerHosted(state: AppState, plugin: HostedPlugin): Promise<void> {
  const db = state.db();
  try {
    await db.transaction(async (tx) => {
      await tx.unsafe(
        "INSERT INTO omz.platform_plugins (id, name, description, enabled, audience) VALUES ($1, $2, $3, true, $4) " +
          "ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description, " +
          "audience = EXCLUDED.audience, enabled = true, updated_at = now()",
        [plugin.id, plugin.name, plugin.description, jsonParam(tx, serializeAudience(plugin.audience))],
      );
      const hash = createHash("sha256");
      hash.update(plugin.entry, "utf8");
      hash.update(manifestJson(plugin.manifest), "utf8");
      await tx.unsafe(
        "INSERT INTO omz.platform_plugin_versions (plugin_id, version, source, url, digest, manifest) " +
          "VALUES ($1, $2, 'url', $3, $4, $5) ON CONFLICT (plugin_id, version) DO UPDATE SET " +
          "url = EXCLUDED.url, digest = EXCLUDED.digest, manifest = EXCLUDED.manifest",
        [plugin.id, plugin.version, plugin.entry, hash.digest("hex"), jsonParam(tx, serializeManifest(plugin.manifest))],
      );
      await tx.unsafe("UPDATE omz.platform_plugins SET current_version = $2 WHERE id = $1", [plugin.id, plugin.version]);
    });
  } catch (error) {
    throw OmzError.from(error);
  }
}

/** Turns a registered plugin on or off; nothing happens when there is none. */
export async function setHostedState(state: AppState, id: string, wanted: ModuleState): Promise<void> {
  const sql = state.db().pool();
  try {
    await sql.unsafe("UPDATE omz.platform_plugins SET enabled = $2, updated_at = now() WHERE id = $1", [
      id,
      ModuleState.isEnabled(wanted),
    ]);
  } catch (error) {
    throw OmzError.from(error);
  }
}

/** Deletes a plugin and its versions; nothing happens when there is none. */
export async function removeHosted(state: AppState, id: string): Promise<void> {
  const sql = state.db().pool();
  try {
    await sql.unsafe("DELETE FROM omz.platform_plugins WHERE id = $1", [id]);
  } catch (error) {
    throw OmzError.from(error);
  }
}
