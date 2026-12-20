//! The audit log entries for module changes: install, update, enable, disable, remove and purge.
//! Each entry names who acted, the module and its version, and whether the change worked.

import { type Actor, type AppState, audit, logger, OmzError } from "../../core/index.ts";
import * as store from "./store.ts";

const log = logger("omz_services::changes");

/** A change to a module that the audit log records as `modules.<change>`. */
export type ModuleChange = "install" | "update" | "enable" | "disable" | "remove" | "purge";

/** A service module installed on the server, or a module compiled into it. */
export type ModuleKind = "service" | "built_in";

/** What an entry records besides the actor: the module's kind and version, and the outcome. */
export interface ChangeRecord {
  kind: ModuleKind;
  version: string | null;
  outcome: "ok" | "failed";
  /** The error code of a failed change. */
  error?: string;
}

/**
 * Runs `work` and records it as `modules.<change>` on `module:<id>`, also when it fails.
 * `after` names the module and its version from what `work` returned; `target` names them when there is nothing
 * after, as for a failed change or a removal.
 * Writing the entry can fail; that is logged and the answer stays as it was.
 */
export async function recordChange<T>(
  state: AppState,
  actor: Actor,
  change: ModuleChange,
  target: { kind: ModuleKind; id: string; before: string | null },
  work: () => Promise<T>,
  after: (done: T) => { id: string; version: string } | null,
): Promise<T> {
  let done: T;
  try {
    done = await work();
  } catch (error) {
    const code = OmzError.from(error).body().error.code;
    await write(state, actor, change, target.id, {
      kind: target.kind,
      version: target.before,
      outcome: "failed",
      error: code,
    });
    throw error;
  }
  const named = after(done);
  await write(state, actor, change, named?.id ?? target.id, {
    kind: target.kind,
    version: named?.version ?? target.before,
    outcome: "ok",
  });
  return done;
}

/** The version of service module `id` as stored now, or `null` when it is not installed or cannot be read. */
export async function storedVersion(state: AppState, id: string): Promise<string | null> {
  try {
    return (await store.find(state.db().pool(), id))?.manifest.version ?? null;
  } catch {
    return null;
  }
}

async function write(
  state: AppState,
  actor: Actor,
  change: ModuleChange,
  id: string,
  record: ChangeRecord,
): Promise<void> {
  try {
    await audit.record(state.db().pool(), actor, `modules.${change}`, `module:${id}`, record);
  } catch (error) {
    log.warn("a module change is missing from the audit log", { module: id, change, error: String(error) });
  }
}
