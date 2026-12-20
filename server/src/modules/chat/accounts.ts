import { type AppState, logger, OmzError, type PersonRef } from "../../core/index.ts";
import { type Output, Runtime, ZULIP } from "../../lib/runtime/index.ts";
import * as storage from "./storage.ts";
import {
  type Account,
  deleteAccount,
  findAccount,
  ownerAccount,
  ownerEmail,
  storeAccount,
  storeOwner,
  storeOwnerPassword,
  storeRealm,
  storedOwnerAccount,
  storedOwnerPassword,
} from "./storage.ts";
import {
  createUser,
  deactivateUser,
  fetchApiKey,
  randomPassword,
  reactivateUser,
  serverRealmName,
  setCurrentAvatar,
  setFullName,
  setRole,
  userByEmail,
} from "./zulip.ts";

const log = logger("omz_chat::accounts");

const DEFAULT_OWNER_EMAIL = "chat-service@chat.invalid";
const DEFAULT_REALM_NAME = "Workspace";
const PASSWORD_FILE = "/tmp/omz-chat-owner-password";
const ZULIP_DEPLOYMENT = "/home/zulip/deployments/current";
export const COMMAND_TIMEOUT_MS = 30_000;
/** How much of a failed command's stdout and stderr its error keeps. */
export const OUTPUT_TAIL = 4096;

/** A person's role in chat, as Zulip knows it. */
export type ChatRole = "Owner" | "Admin" | "Member" | "Guest";
export const ChatRole = {
  Owner: "Owner",
  Admin: "Admin",
  Member: "Member",
  Guest: "Guest",
} as const satisfies Record<ChatRole, ChatRole>;

/** Zulip's numeric role value. */
export function zulipRole(role: ChatRole): number {
  switch (role) {
    case "Owner":
      return 100;
    case "Admin":
      return 200;
    case "Member":
      return 400;
    case "Guest":
      return 600;
  }
}

type Realm = { kind: "exists"; name: string } | { kind: "missing" };

export async function bootstrap(state: AppState): Promise<void> {
  const name = await serverRealmName(state);
  const realm: Realm = name !== null ? { kind: "exists", name } : { kind: "missing" };
  const storedOwner = await storedOwnerAccount(state);
  if (realm.kind === "exists" && storedOwner !== null) {
    await storeRealm(state, "", realm.name);
    return;
  }

  const email = (await ownerEmail(state)) ?? state.config().zulip.adminUser ?? DEFAULT_OWNER_EMAIL;
  const password = await bootstrapPassword(state, realm);
  await storeOwnerPassword(state, password);
  const realmName = await ensureRealm(state, realm, email, password);
  const fetched = await fetchApiKey(state, email, password);
  await storeOwner(state, fetched.email, fetched.apiKey);
  await storeRealm(state, "", realmName);
}

async function bootstrapPassword(state: AppState, realm: Realm): Promise<string> {
  const stored = await storedOwnerPassword(state);
  if (stored !== null) {
    return stored;
  }
  if (realm.kind === "exists") {
    const password = state.config().zulip.adminPassword;
    if (password === undefined) {
      throw bootstrapCredentialsError();
    }
    return password.expose();
  }
  return randomPassword();
}

async function ensureRealm(state: AppState, realm: Realm, email: string, password: string): Promise<string> {
  if (realm.kind === "exists") {
    return realm.name;
  }
  const name = (await storage.realmName(state)) ?? DEFAULT_REALM_NAME;
  const runtime = Runtime.fromConfig(state.config());
  await createRootRealm(runtime, email, name, password);
  return name;
}

/** Who a chat account belongs to: a person, or a service module's own account. */
export type AccountKind = "person" | "service";

/**
 * Gives `person` a chat account with `role`, or sets the role of the one they have.
 * Zulip keeps a deactivated user's email and refuses a new user with it ("Email is already in use").
 * Then a service module gets its old account back ([`reactivateService`]).
 * A person gets a new one, and the old account moves to another address ([`retireAndCreate`]).
 * An active user with that email is never taken over.
 */
export async function provision(
  state: AppState,
  person: PersonRef,
  role: ChatRole,
  kind: AccountKind = "person",
): Promise<void> {
  const owner = await ownerAccount(state);
  const existing = await findAccount(state, person.id);
  if (existing !== null) {
    await setRole(state, owner, existing.zulipUserId, zulipRole(role));
    return;
  }

  const password = randomPassword();
  let userId: bigint;
  try {
    userId = await createUser(state, owner, person.email, person.name, password);
  } catch (error) {
    const held = await userByEmail(state, owner, person.email).catch(() => null);
    if (held === null || held.isActive) throw error;
    userId =
      kind === "service"
        ? await reactivateService(state, owner, person, held.userId, password)
        : await retireAndCreate(state, owner, person, held.userId, password);
  }
  const fetched = await fetchApiKey(state, person.email, password);
  await storeAccount(state, person.id, userId, fetched.email, fetched.apiKey);
  await setRole(state, owner, userId, zulipRole(role));
}

/**
 * Brings back a service module's deactivated Zulip user `userId`, with `password` and the module's name.
 * The module, removed and installed again, keeps its chat history.
 */
async function reactivateService(
  state: AppState,
  owner: Account,
  person: PersonRef,
  userId: bigint,
  password: string,
): Promise<bigint> {
  // The password first: a failure leaves the user deactivated, so the next provision tries again.
  await setPassword(Runtime.fromConfig(state.config()), person.email, password);
  await reactivateUser(state, owner, userId);
  await setFullName(state, owner, userId, person.name);
  log.info("a service module's chat account is active again", { zulip_user_id: userId });
  return userId;
}

/**
 * Moves the deactivated Zulip user `userId` to the address [`retiredEmail`] and creates a new user for `person`.
 * The old account keeps its history, so a new person with a reused address does not see it.
 */
async function retireAndCreate(
  state: AppState,
  owner: Account,
  person: PersonRef,
  userId: bigint,
  password: string,
): Promise<bigint> {
  await changeEmail(Runtime.fromConfig(state.config()), person.email, retiredEmail(userId));
  log.info("a deactivated chat account moved to make room for a new one", { zulip_user_id: userId });
  return createUser(state, owner, person.email, person.name, password);
}

/** The address a retired Zulip user moves to, so a new user can take its old one. */
export function retiredEmail(userId: bigint): string {
  return `deleted-${userId}@omz.invalid`;
}

export async function deactivate(state: AppState, person: PersonRef): Promise<void> {
  const account = await findAccount(state, person.id);
  if (account === null) {
    return;
  }
  const owner = await ownerAccount(state);
  await deactivateUser(state, owner, account.zulipUserId);
  await deleteAccount(state, person.id);
}

export async function setAvatar(
  state: AppState,
  person: string,
  bytes: Uint8Array,
  contentType: string,
): Promise<void> {
  const account = await storage.account(state, person);
  await setCurrentAvatar(state, account, bytes, contentType);
}

/**
 * Creates the realm and its owner with `manage.py` in the Zulip container.
 * The password travels on standard input into a file only the zulip user reads, never on a command line.
 */
export async function createRootRealm(
  runtime: Runtime,
  email: string,
  name: string,
  password: string,
): Promise<void> {
  const writeCommand = `umask 077; cat > ${PASSWORD_FILE}; chown zulip ${PASSWORD_FILE}; chmod 600 ${PASSWORD_FILE}`;
  await zulipExec(runtime, ["sh", "-c", writeCommand], new TextEncoder().encode(password));

  const createCommand = `cd /home/zulip/deployments/current && ./manage.py create_realm --string-id '' --password-file ${PASSWORD_FILE} --automated ${shellQuote(name)} ${shellQuote(email)} 'Chat service'`;
  const creation = await settle(zulipExec(runtime, ["su", "zulip", "-c", createCommand], null));
  const cleanup = await settle(zulipExec(runtime, ["rm", "-f", PASSWORD_FILE], null));
  if (creation.ok && cleanup.ok) {
    await setOwnerCreationRole(runtime, email);
    await renameEngineChannel(runtime, email);
    return;
  }
  if (!creation.ok && !cleanup.ok) {
    log.error("failed to remove the temporary chat owner password", { error: debug(cleanup.error) });
    throw creation.error;
  }
  throw creation.ok ? (cleanup as Failed).error : creation.error;
}

/**
 * Gives a Zulip user a new password with `manage.py change_password`, as the zulip user.
 * The command reads the password twice from standard input, so it never appears on a command line or on disk.
 */
export async function setPassword(runtime: Runtime, email: string, password: string): Promise<void> {
  const input = new TextEncoder().encode(`${password}\n${password}\n`);
  await zulipExec(runtime, manageArgv(["change_password", "--realm=", email]), input);
}

/** Moves a Zulip user from `email` to `newEmail` with `manage.py change_user_email`. */
export async function changeEmail(runtime: Runtime, email: string, newEmail: string): Promise<void> {
  await zulipExec(runtime, manageArgv(["change_user_email", "--realm=", email, newEmail]), null);
}

/** `manage.py` with `args`, as the zulip user in the deployment directory: argv only, no shell. */
export function manageArgv(args: string[]): string[] {
  return ["runuser", "-u", "zulip", "--", "env", "-C", ZULIP_DEPLOYMENT, "./manage.py", ...args];
}

async function setOwnerCreationRole(runtime: Runtime, email: string): Promise<void> {
  const command = `cd /home/zulip/deployments/current && ./manage.py change_user_role -r '' ${shellQuote(email)} can_create_users`;
  await zulipExec(runtime, ["su", "zulip", "-c", command], null);
}

/** The name a new realm's update channel gets instead of the engine's own name. */
export const UPDATES_CHANNEL = "announcements";

/**
 * Renames the channel a new Zulip realm creates under the engine's name ("Zulip") to [`UPDATES_CHANNEL`].
 * Runs only right after the realm is created, so an existing installation keeps its channels.
 * A failure is logged and creation goes on: the channel keeps its name.
 */
async function renameEngineChannel(runtime: Runtime, email: string): Promise<void> {
  const code = [
    "from zerver.models import Realm, Stream, UserProfile",
    "from zerver.actions.streams import do_rename_stream",
    "realm = Realm.objects.get(string_id='')",
    "stream = Stream.objects.filter(realm=realm, name='Zulip', deactivated=False).first()",
    `owner = UserProfile.objects.get(realm=realm, delivery_email=${JSON.stringify(email)})`,
    `stream is None or do_rename_stream(stream, ${JSON.stringify(UPDATES_CHANNEL)}, owner)`,
  ].join("; ");
  const renamed = await settle(zulipExec(runtime, manageArgv(["shell", "-c", code]), null));
  if (!renamed.ok) log.warn("the new chat realm keeps its Zulip channel name", { error: debug(renamed.error) });
}

/** Runs `argv` in the Zulip container, failing with its output's end on a non-zero exit. */
export async function zulipExec(runtime: Runtime, argv: string[], input: Uint8Array | null): Promise<void> {
  let found: Output;
  try {
    // `timeout(COMMAND_TIMEOUT, runtime.exec(..))`: an aborted signal kills the child as a dropped future did.
    found = await runtime.exec(ZULIP, argv, input ?? undefined, { signal: AbortSignal.timeout(COMMAND_TIMEOUT_MS) });
  } catch (error) {
    // The deadline is `tokio::time::timeout`'s, whose error prints as `Elapsed(())`.
    const deadline = error instanceof DOMException && error.name === "TimeoutError";
    throw commandErrorFrom(deadline ? "Elapsed(())" : error);
  }
  if (found.success()) {
    return;
  }
  const status = found.code === undefined ? "killed by a signal" : `exit status: ${found.code}`;
  throw commandFailed(status, found.stdout, found.stderr);
}

/** The last `OUTPUT_TAIL` bytes of a command's output, as text. */
export function tail(bytes: Uint8Array): string {
  const start = Math.max(0, bytes.length - OUTPUT_TAIL);
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(start));
  return text.trim();
}

function commandFailed(status: string, stdout: Uint8Array, stderr: Uint8Array): OmzError {
  const out = tail(stdout);
  const err = tail(stderr);
  log.error("chat realm command failed", { status, stdout: out, stderr: err });
  return OmzError.domain(
    502,
    "chat_realm_bootstrap_failed",
    `the Zulip realm bootstrap command failed (${status})\nstdout: ${out}\nstderr: ${err}`,
    "Check that the chat container is running and retry bootstrap.",
  );
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function commandErrorFrom(source: unknown): OmzError {
  log.error("chat realm command could not run", { error: debug(source) });
  return commandError();
}

function commandError(): OmzError {
  return OmzError.domain(
    502,
    "chat_realm_bootstrap_failed",
    "the Zulip realm bootstrap command failed",
    "Check that the chat container is running and retry bootstrap.",
  );
}

function bootstrapCredentialsError(): OmzError {
  return OmzError.domain(
    503,
    "chat_owner_credentials_missing",
    "chat owner credentials are required to bootstrap the existing realm",
    "Configure the chat service owner email and password, then retry.",
  );
}

/** `{:?}` of an error source for the log. */
function debug(source: unknown): string {
  return source instanceof Error ? `${source.name}: ${source.message}` : String(source);
}

interface Failed {
  ok: false;
  error: unknown;
}

async function settle(promise: Promise<void>): Promise<{ ok: true } | Failed> {
  try {
    await promise;
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}
