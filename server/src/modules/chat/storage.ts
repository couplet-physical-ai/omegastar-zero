import { type AppState, logger, OmzError, type Sql, settings, string } from "../../core/index.ts";
import { LoadingCache } from "../identity/cache.ts";
import { decrypt, encrypt, readOwnerKey, storeOwnerKey, utf8 } from "./crypto.ts";

const log = logger("omz_chat::storage");

const OWNER_EMAIL_SETTING = "chat.owner_email";
const OWNER_KEY_SETTING = "chat.owner_key";
const OWNER_PASSWORD_SETTING = "chat.owner_password";

/** A person's (or the service owner's) Zulip credentials. */
export interface Account {
  /** Rust `i64`, exact: the `bigint` read from the `int8` column as text, bound back as `int8`. */
  zulipUserId: bigint;
  deliveryEmail: string;
  apiKey: string;
}

/** The database pool, as `state.db()?.pool()`; throws `not_ready` before setup. */
export function pool(state: AppState): Sql {
  return state.db().pool();
}

/** Runs a query, failing as `Error::Db` the way `?` on an `sqlx::Error` did. */
export async function dbQuery<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw OmzError.from(error);
  }
}

/** `settings::get::<String>`: the text stored under `key`; a stored non-string is a 500 `internal_error`. */
export async function getText(state: AppState, key: string): Promise<string | null> {
  return (await settings.get(pool(state), key, string())) ?? null;
}

/** How long a person's decrypted account stays in memory after it was read. */
export const ACCOUNT_TTL_MS = 60_000;

const ACCOUNTS = Symbol("omz_chat::accounts");

/** The state's accounts by person, read on a miss; a missing account is not kept. */
function accounts(state: AppState): LoadingCache<Account, AppState> {
  return state.extension(ACCOUNTS, () => new LoadingCache<Account, AppState>(readAccount, ACCOUNT_TTL_MS));
}

/** The caller's account for a chat request, kept for [`ACCOUNT_TTL_MS`]; [`storeAccount`] and [`deleteAccount`] drop it. */
export async function account(state: AppState, person: string): Promise<Account> {
  return accounts(state).get(person, state);
}

async function readAccount(person: string, state: AppState): Promise<Account> {
  const found = await findAccount(state, person);
  if (found === null) {
    throw OmzError.notFound("chat account");
  }
  return found;
}

export async function findAccount(state: AppState, person: string): Promise<Account | null> {
  const sql = pool(state);
  const rows = await dbQuery(
    () =>
      sql<{ zulip_user_id: number | bigint; delivery_email: string; api_key_encrypted: Uint8Array }[]>`SELECT zulip_user_id, delivery_email, api_key_encrypted FROM omz.chat_accounts WHERE person_id = ${person}`,
  );
  const row = rows[0];
  if (row === undefined) {
    return null;
  }
  const apiKey = utf8(await decrypt(state, row.api_key_encrypted), encryptionErrorFrom);
  return {
    zulipUserId: BigInt(row.zulip_user_id),
    deliveryEmail: row.delivery_email,
    apiKey,
  };
}

export async function storeAccount(
  state: AppState,
  person: string,
  zulipUserId: bigint,
  deliveryEmail: string,
  apiKey: string,
): Promise<void> {
  const encrypted = Buffer.from(await encrypt(state, new TextEncoder().encode(apiKey)));
  const sql = pool(state);
  await dbQuery(
    () =>
      sql`INSERT INTO omz.chat_accounts (person_id, zulip_user_id, delivery_email, api_key_encrypted) VALUES (${person}, ${zulipUserId}, ${deliveryEmail}, ${encrypted}) ON CONFLICT (person_id) DO UPDATE SET zulip_user_id = EXCLUDED.zulip_user_id, delivery_email = EXCLUDED.delivery_email, api_key_encrypted = EXCLUDED.api_key_encrypted, updated_at = now()`,
  );
  accounts(state).forget(person);
}

export async function deleteAccount(state: AppState, person: string): Promise<void> {
  const sql = pool(state);
  await dbQuery(() => sql`DELETE FROM omz.chat_accounts WHERE person_id = ${person}`);
  accounts(state).forget(person);
}

export async function ownerEmail(state: AppState): Promise<string | null> {
  return getText(state, OWNER_EMAIL_SETTING);
}

export async function storeOwner(state: AppState, email: string, apiKey: string): Promise<void> {
  const encryptedKey = await storeOwnerKey(state, apiKey);
  await settings.set(pool(state), OWNER_EMAIL_SETTING, email);
  await settings.set(pool(state), OWNER_KEY_SETTING, encryptedKey);
  const sql = pool(state);
  await dbQuery(() => sql`DELETE FROM omz.settings WHERE key = ${OWNER_PASSWORD_SETTING}`);
}

export async function ownerAccount(state: AppState): Promise<Account> {
  const owner = await storedOwnerAccount(state);
  if (owner === null) {
    throw notBootstrapped();
  }
  return owner;
}

export async function storedOwnerAccount(state: AppState): Promise<Account | null> {
  const email = await getText(state, OWNER_EMAIL_SETTING);
  const encoded = await getText(state, OWNER_KEY_SETTING);
  if (email !== null && encoded !== null) {
    return {
      zulipUserId: 0n,
      deliveryEmail: email,
      apiKey: await readOwnerKey(state, encoded),
    };
  }
  if (email === null && encoded === null) {
    return null;
  }
  throw notBootstrapped();
}

export async function storedOwnerPassword(state: AppState): Promise<string | null> {
  const encoded = await getText(state, OWNER_PASSWORD_SETTING);
  return encoded === null ? null : readOwnerKey(state, encoded);
}

export async function storeOwnerPassword(state: AppState, password: string): Promise<void> {
  const encrypted = await storeOwnerKey(state, password);
  await settings.set(pool(state), OWNER_PASSWORD_SETTING, encrypted);
}

export async function realmName(state: AppState): Promise<string | null> {
  return getText(state, "chat.realm_name");
}

export async function storeRealm(state: AppState, stringId: string, name: string): Promise<void> {
  await settings.set(pool(state), "chat.realm", stringId);
  await settings.set(pool(state), "chat.realm_name", name);
}

function encryptionErrorFrom(source: unknown): OmzError {
  log.error("stored chat credential is invalid", { error: source instanceof Error ? `${source.name}: ${source.message}` : String(source) });
  return encryptionError();
}

function encryptionError(): OmzError {
  return OmzError.domain(
    500,
    "chat_encryption_failed",
    "chat credential encryption failed",
    "Check the server encryption setting and try again.",
  );
}

function notBootstrapped(): OmzError {
  return OmzError.domain(
    503,
    "chat_not_bootstrapped",
    "chat account service has not been bootstrapped",
    "Run chat bootstrap, then retry.",
  );
}
