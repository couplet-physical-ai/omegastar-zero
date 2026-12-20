// Each person has an account in the signing engine.
//
// The engine exposes no API for accounts, tokens or webhooks.
// The server creates accounts through sign-up, then writes supporting rows directly to the engine database.
// Sign-up also creates each person's team.
// The server verifies the email and renames the team. The audit trail then attributes tokens to that team.
//
// Each person gets an API token and webhook.
// Tokens are stored as SHA-512, matching the engine's own token storage.
// The plain token stays in module secrets. It is never shown.
// Sign-up and sign-in are closed to everyone else. The gate returns 404.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { STATUS_CODES } from "node:http";

import postgres from "postgres";

import { type AppState, OmzError, logger, uuidSimple } from "../../core/index.ts";
import { ensureSecret, putSecret, secret } from "../services/index.ts";
import { Documenso } from "./documenso.ts";
import { HOOK_SECRET, engineDatabaseUrl, hookUrl, load, notReady, stateBase } from "./engine.ts";
import { ID } from "./perms.ts";
import { type Person, asciiLowercase } from "./model.ts";
import { forgetWaiting } from "./waiting.ts";

type Sql = postgres.Sql;

const TOKEN_NAME = "omz";
const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
/** The engine events that become notifications and live updates. */
const EVENTS = [
  "DOCUMENT_SENT",
  "DOCUMENT_OPENED",
  "DOCUMENT_SIGNED",
  "DOCUMENT_RECIPIENT_COMPLETED",
  "DOCUMENT_COMPLETED",
  "DOCUMENT_REJECTED",
] as const;
const SIGN_UP_TIMEOUT_MS = 60_000;
const log = logger("omz_sign::people");

/** One holder at a time, as tokio's `Mutex`. */
class Lock {
  #tail: Promise<void> = Promise.resolve();

  async run<T>(work: () => Promise<T>): Promise<T> {
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const before = this.#tail;
    this.#tail = before.then(() => held);
    await before;
    try {
      return await work();
    } finally {
      release();
    }
  }
}

/** The engine's database, for the rows the engine has no API for. */
let enginePool: Sql | null = null;
const POOL_LOCK = new Lock();
/** One provisioning at a time, so two first calls of one person make one account. */
const PROVISIONING = new Lock();

/** A person's way into the engine. The token stays private: it never shows in logs or JSON. */
export class Account {
  readonly person: Person;
  readonly team: number;
  readonly #token: string;

  constructor(person: Person, team: number, token: string) {
    this.person = person;
    this.team = team;
    this.#token = token;
  }

  /** The engine's API as this person. */
  client(app: AppState, base: string, signal: AbortSignal | null = null): Documenso {
    return new Documenso(app.http(), base, this.#token, signal);
  }

  toJSON(): { person: Person; team: number } {
    return { person: this.person, team: this.team };
  }
}

function failed(what: string, error: unknown): OmzError {
  return OmzError.domain(
    502,
    "sign_engine",
    `cannot ${what}: ${error instanceof Error ? error.message : String(error)}`,
    "sign.admin_status shows the engine; services.logs sign what it wrote.",
  );
}

/** `length` characters drawn from lowercase letters and digits. */
export function random(length: number): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const byte of bytes) out += ALPHABET[byte % ALPHABET.length] ?? "a";
  return out;
}

/** How the engine stores a token: SHA-512, hex. */
export function tokenHash(token: string): string {
  return createHash("sha512").update(token, "utf8").digest("hex");
}

/**
 * A stable address from the documentation range for `person`, which the engine's sign-up counts its limit
 * by: three accounts per address in three hours.
 */
export function pseudoAddress(person: string): string {
  const bytes = Buffer.from(uuidSimple(person), "hex");
  return `198.18.${bytes[14] ?? 0}.${bytes[15] ?? 0}`;
}

export function secretName(person: string): string {
  return `token.${person.toLowerCase()}`;
}

/** postgres.js options for a connection string with sqlx's TLS words (`sslmode`, `sslrootcert`). */
function connectOptions(text: string): { url: string; options: postgres.Options<Record<string, never>> } {
  const url = new URL(text);
  const mode = url.searchParams.get("sslmode") ?? "prefer";
  const root = url.searchParams.get("sslrootcert");
  const connection: Record<string, string> = {};
  const name = url.searchParams.get("application_name");
  if (name !== null) connection.application_name = name;
  const options = url.searchParams.get("options");
  if (options !== null) {
    for (const match of options.matchAll(/-c\s*([^=\s]+)=(\S+)/g)) {
      if (match[1] !== undefined && match[2] !== undefined) connection[match[1]] = match[2];
    }
  }
  url.search = "";
  const ca = root === null ? undefined : readFileSync(root, "utf8");
  let ssl: postgres.Options<Record<string, never>>["ssl"];
  // sqlx's `PgSslMode` behavior in v0.2.5: `require` and `prefer` encrypt without checking certificates.
  // `verify-ca` checks the chain but not the host name. `verify-full` checks both.
  switch (mode) {
    case "disable":
      ssl = false;
      break;
    case "require":
      ssl = "require";
      break;
    case "verify-ca":
      ssl = { ca, rejectUnauthorized: true, checkServerIdentity: () => undefined };
      break;
    case "verify-full":
      ssl = ca === undefined ? "verify-full" : { ca, rejectUnauthorized: true };
      break;
    default:
      ssl = "prefer";
  }
  return { url: url.toString(), options: { max: 3, connect_timeout: 10, ssl, connection, onnotice: () => {} } };
}

export async function pool(app: AppState): Promise<Sql> {
  return POOL_LOCK.run(async () => {
    if (enginePool !== null) return enginePool;
    const { url, options } = connectOptions(String(await engineDatabaseUrl(app)));
    const sql = postgres(url, options);
    try {
      await sql.unsafe("SELECT 1");
    } catch (error) {
      await sql.end({ timeout: 0 }).catch(() => {});
      throw error;
    }
    enginePool = sql;
    return sql;
  });
}

/** Drops the engine database's connections, as before a restore. */
export async function forgetPool(): Promise<void> {
  const held = await POOL_LOCK.run(async () => {
    const sql = enginePool;
    enginePool = null;
    return sql;
  });
  if (held !== null) await held.end();
}

async function personOf(app: AppState, id: string): Promise<Person> {
  const rows = await app.db().sql.unsafe("SELECT name, email, active FROM omz.people WHERE id = $1", [id]);
  const row = rows[0];
  if (row === undefined) throw OmzError.notFound("person");
  if (row.active !== true) throw OmzError.forbidden("an active account");
  return { person_id: id, name: row.name as string, email: row.email as string };
}

/**
 * The account of `person`, made on first use. `signal` aborts the engine's sign-up when the request that asked
 * for the account goes away.
 */
export async function ensure(app: AppState, personId: string, signal: AbortSignal | null = null): Promise<Account> {
  const account = await known(app, personId);
  if (account !== null) return account;
  return PROVISIONING.run(async () => {
    const again = await known(app, personId);
    if (again !== null) return again;
    return provision(app, personId, signal);
  });
}

export async function known(app: AppState, personId: string): Promise<Account | null> {
  const rows = await app.db().sql.unsafe(
      "SELECT s.engine_team, p.name, p.email FROM omz.sign_people s JOIN omz.people p ON p.id = s.person_id " +
        "WHERE s.person_id = $1 AND s.active AND p.active",
      [personId],
    );
  const row = rows[0];
  if (row === undefined) return null;
  const token = await secret(app, ID, secretName(personId));
  if (token === null || token === undefined || token === "") return null;
  return new Account(
    { person_id: personId, name: row.name as string, email: row.email as string },
    Number(row.engine_team),
    token,
  );
}

/** Makes the engine account, team name, token and webhook of `personId`. */
async function provision(app: AppState, personId: string, signal: AbortSignal | null): Promise<Account> {
  const state = await load(app);
  const base = stateBase(state);
  const publicUrl = state.public_url;
  if (base === null || base === undefined || publicUrl === null || publicUrl === undefined) {
    throw notReady("the signing engine is not running yet");
  }
  const who = await personOf(app, personId);
  const engineDb = await pool(app);
  const email = asciiLowercase(who.email);
  if ((await userId(engineDb, email)) === null) {
    await signUp(app, base, publicUrl, who, personId, signal);
  }
  const user = await userId(engineDb, email);
  if (user === null) throw failed("make the engine account", "it did not appear");
  const team = await prepare(engineDb, user, who.name);
  const token = await mint(engineDb, user, team);
  await putSecret(app, ID, secretName(personId), token);
  const webhook = await hook(app, engineDb, personId, user, team);
  await app.db().sql.unsafe(
      "INSERT INTO omz.sign_people (person_id, engine_user, engine_team, email, webhook_id, active) " +
        "VALUES ($1, $2, $3, $4, $5, true) ON CONFLICT (person_id) DO UPDATE SET engine_user = EXCLUDED.engine_user, " +
        "engine_team = EXCLUDED.engine_team, email = EXCLUDED.email, webhook_id = EXCLUDED.webhook_id, active = true, " +
        "updated_at = now()",
      [personId, user, team, email, webhook],
    );
  log.info("made the person's signing account", { person_id: personId, user, team });
  return new Account(who, team, token);
}

/** Marks the account's email verified and names its own team after the person; answers the team. */
async function prepare(engineDb: Sql, user: number, name: string): Promise<number> {
  await engineDb.unsafe(
    'UPDATE "User" SET "emailVerified" = coalesce("emailVerified", now()), disabled = false WHERE id = $1',
    [user],
  );
  const rows = await engineDb.unsafe(
    'SELECT t.id FROM "Team" t JOIN "Organisation" o ON o.id = t."organisationId" ' +
      "WHERE o.\"ownerUserId\" = $1 AND o.type = 'PERSONAL' ORDER BY t.id LIMIT 1",
    [user],
  );
  const row = rows[0];
  if (row === undefined) throw failed("find the person's team", "the engine made none");
  const team = Number(row.id);
  await engineDb.unsafe('UPDATE "Team" SET name = $2 WHERE id = $1', [team, name]);
  return team;
}

/** Replaces the account's token with a new one and answers it. */
async function mint(engineDb: Sql, user: number, team: number): Promise<string> {
  const token = `api_${random(32)}`;
  await engineDb.begin(async (tx) => {
    await tx.unsafe('DELETE FROM "ApiToken" WHERE "userId" = $1 AND name = $2', [user, TOKEN_NAME]);
    await tx.unsafe(
      'INSERT INTO "ApiToken" (name, token, algorithm, "userId", "teamId") VALUES ($1, $2, \'SHA512\', $3, $4)',
      [TOKEN_NAME, tokenHash(token), user, team],
    );
  });
  return token;
}

async function userId(engineDb: Sql, email: string): Promise<number | null> {
  const rows = await engineDb.unsafe('SELECT id FROM "User" WHERE lower(email) = $1', [email]);
  const row = rows[0];
  return row === undefined ? null : Number(row.id);
}

/** `StatusCode`'s `Display`: `400 Bad Request`, `<unknown status code>` for a code without a phrase. */
function statusText(status: number): string {
  return `${status} ${STATUS_CODES[status] ?? "<unknown status code>"}`;
}

/** Signs `who` up through the engine's own sign-up, with a password nobody keeps. */
export async function signUp(
  app: AppState,
  base: string,
  publicUrl: string,
  who: Person,
  personId: string,
  signal: AbortSignal | null,
): Promise<void> {
  let origin: string;
  try {
    origin = new URL(publicUrl).origin;
  } catch {
    throw failed("read the public address", "relative URL without a base");
  }
  const password = `${random(20)}-${random(8)}A9!`;
  const target = `${base}/api/auth/email-password/signup`;
  let response: Response;
  try {
    response = await app.http().fetch(target, {
      method: "POST",
      headers: {
        origin,
        "x-forwarded-for": pseudoAddress(personId),
        "content-type": "application/json",
      },
      // `json!` sorts the keys.
      body: JSON.stringify({ email: who.email, name: who.name, password }),
      timeoutMs: SIGN_UP_TIMEOUT_MS,
      ...(signal === null ? {} : { signal }),
    });
  } catch (error) {
    throw failed("reach the engine's sign-up", error instanceof Error ? error.message : String(error));
  }
  if (response.ok) return;
  // `Response::text` without the charset feature: `String::from_utf8_lossy`, a leading BOM kept.
  const body = await response
    .arrayBuffer()
    .then((bytes) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes))
    .catch(() => "");
  throw failed("make the engine account", `${statusText(response.status)}: ${Array.from(body).slice(0, 300).join("")}`);
}

/** The webhook id the server gives `person`'s webhook. */
export function hookId(person: string): string {
  return `omz_${person.replaceAll("-", "").toLowerCase()}`;
}

/** Points `person`'s webhook at the server, made or updated; `null` without a webhook address. */
async function hook(app: AppState, engineDb: Sql, person: string, user: number, team: number): Promise<string | null> {
  const url = await hookUrl(app);
  if (url === null || url === undefined) {
    log.warn("Sign has no webhook address; set [runtime] daemon_address or sign.admin_reconfigure hook_url");
    return null;
  }
  const hookSecret = await ensureSecret(app, ID, HOOK_SECRET);
  const id = hookId(person);
  await engineDb.unsafe(
    'INSERT INTO "Webhook" (id, "webhookUrl", "eventTriggers", secret, enabled, "userId", "teamId", "updatedAt") ' +
      'VALUES ($1, $2, $3::"WebhookTriggerEvents"[], $4, true, $5, $6, now()) ' +
      'ON CONFLICT (id) DO UPDATE SET "webhookUrl" = EXCLUDED."webhookUrl", "eventTriggers" = EXCLUDED."eventTriggers", ' +
      'secret = EXCLUDED.secret, enabled = true, "teamId" = EXCLUDED."teamId", "updatedAt" = now()',
    [id, url, engineDb.array([...EVENTS]), hookSecret, user, team] as never,
  );
  return id;
}

/** Points every webhook the server made at the current webhook address. */
export async function followHookUrl(app: AppState): Promise<void> {
  const rows = await app.db().sql.unsafe("SELECT person_id, engine_user, engine_team FROM omz.sign_people WHERE active");
  if (rows.length === 0) return;
  const engineDb = await pool(app);
  for (const row of rows) {
    const person = row.person_id as string;
    const id = await hook(app, engineDb, person, Number(row.engine_user), Number(row.engine_team));
    await app.db().sql.unsafe("UPDATE omz.sign_people SET webhook_id = $2 WHERE person_id = $1", [person, id]);
  }
}

/** Takes the token and webhook of everyone who left: their engine account stays, unusable. */
export async function retire(app: AppState): Promise<void> {
  const gone = await app.db().sql.unsafe(
      "SELECT s.person_id, s.engine_user FROM omz.sign_people s LEFT JOIN omz.people p ON p.id = s.person_id " +
        "WHERE s.active AND (p.id IS NULL OR NOT p.active)",
    );
  if (gone.length === 0) return;
  const engineDb = await pool(app);
  for (const row of gone) {
    const person = row.person_id as string;
    await lockOut(engineDb, person, Number(row.engine_user));
    await putSecret(app, ID, secretName(person), "");
    await app.db().sql.unsafe("UPDATE omz.sign_people SET active = false, updated_at = now() WHERE person_id = $1", [person]);
    forgetWaiting();
    log.info("retired the person's signing account", { person });
  }
}

async function lockOut(engineDb: Sql, person: string, user: number): Promise<void> {
  await engineDb.unsafe('DELETE FROM "ApiToken" WHERE "userId" = $1 AND name = $2', [user, TOKEN_NAME]);
  await engineDb.unsafe('DELETE FROM "Webhook" WHERE id = $1', [hookId(person)]);
  await engineDb.unsafe('UPDATE "User" SET disabled = true WHERE id = $1', [user]);
}

/** Makes an account for every active person now; answers how many have one. */
export async function sync(app: AppState): Promise<number> {
  const people = await app.db().sql.unsafe("SELECT id FROM omz.people WHERE active ORDER BY created_at");
  let ready = 0;
  for (const row of people) {
    const id = row.id as string;
    try {
      await ensure(app, id);
      ready += 1;
    } catch (error) {
      log.warn("cannot make the person's signing account", { error: String(error), person: id });
    }
  }
  return ready;
}

/** The people with an active signing account, who may have sent documents. */
export async function senders(app: AppState): Promise<string[]> {
  const rows = await app.db().sql.unsafe(
    "SELECT s.person_id FROM omz.sign_people s JOIN omz.people p ON p.id = s.person_id " +
      "WHERE s.active AND p.active ORDER BY s.person_id",
  );
  return rows.map((row) => row.person_id as string);
}

/** How many people have an account. */
export async function count(app: AppState): Promise<number> {
  const rows = await app.db().sql.unsafe("SELECT count(*) FROM omz.sign_people WHERE active");
  return Number(rows[0]?.count ?? 0);
}

/** `i32::try_from(team).unwrap_or_default()`. */
function asI32(team: number | bigint): number {
  const value = typeof team === "bigint" ? team : BigInt(Math.trunc(team));
  return value >= -2147483648n && value <= 2147483647n ? Number(value) : 0;
}

/** The person whose team is `team`. */
export async function ownerOfTeam(app: AppState, team: number | bigint): Promise<string | null> {
  const rows = await app.db().sql.unsafe("SELECT person_id FROM omz.sign_people WHERE engine_team = $1", [asI32(team)]);
  const row = rows[0];
  return row === undefined ? null : (row.person_id as string);
}
