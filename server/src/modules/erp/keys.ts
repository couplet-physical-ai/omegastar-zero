// Each person reaches the ERP with their own `ERPNext` user and key, made on first use through the bridge
// and kept encrypted. The OMZ service key only provisions people; it never makes a person's call.

import { z } from "zod";

import { OmzError, compareUtf8, fromValue, serde } from "../../core/index.ts";
import type { Actor, AppState } from "../../core/index.ts";
import { nameOf } from "../notify/index.ts";
import * as crypto from "./crypto.ts";
import * as engineMod from "./engine.ts";
import { Frappe } from "./frappe.ts";
import { READ } from "./index.ts";
import { ErpError } from "./model.ts";
import * as store from "./store.ts";
import type { Engine } from "./store.ts";

/** The caller as the ERP knows them. */
export interface Session {
  person: string;
  user: string;
  frappe: Frappe;
  engine: Engine;
}

/** Who the caller is: their person id, email and the permissions that decide their ERP roles. */
export interface Caller {
  person: string;
  email: string | null;
  permissions: string[];
  /** A session carries every role of the person; an API key only its scopes. */
  complete: boolean;
}

function sortedUnique(list: string[]): string[] {
  const all = list.toSorted(compareUtf8);
  return all.filter((item, index) => index === 0 || all[index - 1] !== item);
}

function coreError(error: OmzError): ErpError {
  return new ErpError({ kind: "Core", error });
}

/** A core error as the ERP's, as `?` turns one into `ErpError::Core`. */
function asErp(error: unknown): unknown {
  return error instanceof OmzError ? coreError(error) : error;
}

async function erp<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw asErp(error);
  }
}

/** The `erp:*` permissions among `roles`, with `admin` standing for all of them. */
export function relevant(roles: string[]): string[] {
  return sortedUnique(roles.filter((role) => role.startsWith("erp:") || role === "admin"));
}

/** The caller behind `actor`, or why it cannot use ERP documents. */
export function caller(actor: Actor): Caller {
  const data = actor.data;
  switch (data.kind) {
    case "user":
      return { person: data.id, email: data.email, permissions: relevant(data.roles), complete: true };
    case "api_key":
      return { person: data.owner, email: null, permissions: relevant(data.scopes), complete: false };
    case "anonymous":
      throw coreError(OmzError.unauthorized());
    default:
      throw coreError(
        OmzError.domain(
          403,
          "erp_needs_person",
          "ERP documents are read and written as a person",
          "Sign in (omzero login) or use an API key of a person with an erp permission.",
        ),
      );
  }
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

/** Whether the stored key must be issued again for `caller`. */
export function stale(who: Caller, stored: string[] | null): boolean {
  if (stored === null) {
    return true;
  }
  if (who.complete) {
    return !sameList(stored, who.permissions);
  }
  return who.permissions.some((permission) => !stored.includes(permission));
}

/** The permissions to store after provisioning: a session's own, or the union for an API key. */
export function merged(who: Caller, stored: string[] | null): string[] {
  const all = [...who.permissions];
  if (!who.complete) {
    all.push(...(stored ?? []));
  }
  return sortedUnique(all);
}

/** What the bridge's `provision` answers: `struct Provisioned`, `roles` `#[serde(default)]`. */
export const ProvisionedSchema = serde(
  z.object({
    user: z.string(),
    api_key: z.string(),
    api_secret: z.string(),
    roles: serde(z.array(z.string()), { default: true }),
  }),
  { name: "Provisioned" },
);

/** The installed, running engine, or why ERP calls cannot be made. */
export async function running(state: AppState): Promise<Engine> {
  const engine = await erp(() => store.load(state));
  if (engine.phase !== "installed") {
    throw coreError(store.notInstalled());
  }
  if (!engine.enabled) {
    throw coreError(
      OmzError.domain(
        503,
        "erp_disabled",
        "an admin turned the ERP off",
        "An admin turns it on with erp.admin_enable (omzero erp admin-enable).",
      ),
    );
  }
  return engine;
}

interface StoredRow {
  erp_user: string;
  key_encrypted: Uint8Array;
  permissions: string[];
  roles: string[];
}

/** The caller's session, issuing their key first when they have none or their permissions changed. */
export async function session(state: AppState, actor: Actor): Promise<Session> {
  const who = caller(actor);
  if (who.permissions.length === 0) {
    throw coreError(OmzError.forbidden(READ));
  }
  const engine = await running(state);
  return erp(async () => {
    const rows = (await state
      .db()
      .pool()
      .unsafe("SELECT erp_user, key_encrypted, permissions, roles FROM omz.erp_keys WHERE person_id = $1", [
        who.person,
      ])) as unknown as StoredRow[];
    const stored = rows[0] ?? null;
    const have = stored === null ? null : stored.permissions;
    if (stored !== null && !stale(who, have)) {
      const plain = await crypto.decrypt(state, new Uint8Array(stored.key_encrypted));
      let key = "";
      try {
        key = new TextDecoder("utf-8", { fatal: true }).decode(plain);
      } catch {
        key = "";
      }
      return {
        person: who.person,
        user: stored.erp_user,
        frappe: new Frappe(engineMod.baseUrl(engine), key),
        engine,
      };
    }
    return provision(state, who, engine, have);
  });
}

/** Issues the caller's key through the bridge and stores it. */
export async function provision(
  state: AppState,
  who: Caller,
  engine: Engine,
  stored: string[] | null,
): Promise<Session> {
  return erp(async () => {
    const email = who.email ?? (await state.membership(who.person)).email;
    if (email === "") {
      throw coreError(
        OmzError.domain(
          409,
          "erp_needs_email",
          "the person has no email address, which the ERP needs",
          "An admin adds an email address to the person.",
        ),
      );
    }
    const permissions = merged(who, stored);
    const name = await nameOf(state, who.person);
    const service = await engineMod.service(state, engine);
    const answer = await service.call("omz_bridge.api.provision", {
      email,
      full_name: name,
      permissions,
    });
    let made: z.output<typeof ProvisionedSchema>;
    try {
      made = fromValue(ProvisionedSchema, answer);
    } catch (error) {
      throw coreError(OmzError.json(error));
    }
    const key = `${made.api_key}:${made.api_secret}`;
    const sealed = await crypto.encrypt(state, new TextEncoder().encode(key));
    await state
      .db()
      .pool()
      .unsafe(
        "INSERT INTO omz.erp_keys (person_id, erp_user, key_encrypted, permissions, roles) " +
          "VALUES ($1, $2, $3, $4, $5) " +
          "ON CONFLICT (person_id) DO UPDATE SET erp_user = EXCLUDED.erp_user, " +
          "key_encrypted = EXCLUDED.key_encrypted, permissions = EXCLUDED.permissions, " +
          "roles = EXCLUDED.roles, updated_at = now()",
        [who.person, made.user, Buffer.from(sealed), permissions, made.roles],
      );
    return {
      person: who.person,
      user: made.user,
      frappe: new Frappe(engineMod.baseUrl(engine), key),
      engine,
    };
  });
}

/** Forgets the stored key of `person`, so the next call issues a new one. */
export async function forget(state: AppState, person: string): Promise<string | null> {
  return erp(async () => {
    const rows = (await state
      .db()
      .pool()
      .unsafe("DELETE FROM omz.erp_keys WHERE person_id = $1 RETURNING erp_user", [person])) as unknown as Array<{
      erp_user: string;
    }>;
    return rows[0]?.erp_user ?? null;
  });
}

/** Whether `error` is the ERP refusing a person's key. */
function keyRefused(error: unknown): boolean {
  const inner = error instanceof ErpError && error.error !== null ? error.error : error;
  return inner instanceof OmzError && inner.kind === "domain" && inner.code === "erp_key_refused";
}

/** Runs `call` with the caller's session; a key the ERP refuses is issued again once. */
export async function withSession<T>(
  state: AppState,
  actor: Actor,
  call: (session: Session) => Promise<T>,
): Promise<T> {
  const first = await session(state, actor);
  const person = first.person;
  try {
    return await call(first);
  } catch (error) {
    if (!keyRefused(error)) {
      throw error;
    }
  }
  await forget(state, person);
  return call(await sessionAgain(state, actor));
}

async function sessionAgain(state: AppState, actor: Actor): Promise<Session> {
  return session(state, actor);
}
