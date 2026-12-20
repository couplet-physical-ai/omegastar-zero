// Personal API keys let the engine authorize each person. The system account handles administration only.
// The module creates one system account on its first sign-up, and the engine makes it an admin.
// Its session is reserved for workspace, people, API key, and webhook administration.
//
// Each person's work uses their own engine API key. The engine records them as the actor and checks their rights.
//
// The module mints each key by impersonating its owner and stores it as `key:<person id>` in module secrets.
// If the engine refuses a key, the module mints it again.

import postgres from "postgres";
import { z } from "zod";

import { type AppState, logger, OmzError, serde, settings } from "../../core/index.ts";
import { engines, ensureSecret, putSecret, secret } from "../services/index.ts";
import { ENDPOINT_SETTING, type Endpoint, EndpointSchema } from "./engine.ts";
import { Call, engineError, isUnauthorized, Kaneo, whileConnected } from "./kaneo.ts";
import { items, text } from "./model.ts";
import * as people from "./people.ts";

const ID = "tasks";
const log = logger("omz_tasks::bridge");

/** The system account's email; `.invalid` never delivers mail. */
export const SYSTEM_EMAIL = "omz-system@tasks.omz.invalid";
const SYSTEM_NAME = "Omegastar Zero";
/** The secret with the system account's password. */
export const SYSTEM_PASSWORD = "SYSTEM_PASSWORD";
/** The secret with an adopted engine's database URL, used to lift the rate limit of minted keys. */
export const ENGINE_DATABASE = "ENGINE_DATABASE_URL";
const WORKSPACE_SETTING = "tasks.workspace";
export const WORKSPACE_NAME = "Omegastar Zero";
const WORKSPACE_SLUG = "omz";
const KEY_NAME = "omz-bridge";
const HEALTH_WAIT_MS = 120_000;
const NOT_SET_UP_HINT =
  "An admin turns Tasks on in Admin, Modules; the server then starts the task engine within a minute.";

/** The workspace every OMZ project lives in, on the engine it was made on. */
interface Workspace {
  engine: string;
  id: string;
}

/** `Workspace` as `settings::get` reads it. */
const WorkspaceSchema = serde(z.object({ engine: z.string(), id: z.string() }), { name: "Workspace" });

/** One holder at a time, first come first served, as tokio's `Mutex`. */
class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  /** Waits for the lock and answers the function that releases it. */
  async lock(): Promise<() => void> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const before = this.tail;
    this.tail = before.then(() => next);
    await before;
    return release;
  }

  async with<T>(run: () => Promise<T>): Promise<T> {
    const release = await this.lock();
    try {
      return await run();
    } finally {
      release();
    }
  }
}

/** The system account's session, per engine root URL. */
let SESSION: [string, string] | null = null;
/** Minting one key at a time keeps two first calls of a person from minting two. */
const MINTING = new AsyncMutex();
/**
 * One sign-in of the system account at a time.
 * An engine takes only its first sign-up, so of two first calls that both found no account, the second was refused.
 * The password is read under the same lock, so the call that keeps it is the one that signs up with it.
 */
const SIGNING_IN = new AsyncMutex();

/** Drops the cached system session, after a restore or when the engine moved, and every kept setting and key. */
export function forgetSession(): void {
  SESSION = null;
  KEPT = new WeakMap();
}

/**
 * What one server state read before and keeps in memory, so each request does not read it again.
 * The endpoint and workspace settings change only when the module writes them, and it forgets them then.
 * A kept key the engine refuses is read again from the secrets, as before, so a stale one heals itself.
 */
interface Kept {
  /** Settings by key, as `settings.get` last answered them. */
  settings: Map<string, unknown>;
  /** Each person's engine API key, as last read or minted. */
  keys: Map<string, string>;
  /** Counts the forgets, so a read that overlapped one is not kept. */
  generation: number;
  /** The workspace's project list as each person last read it, by workspace and person, with when the read began. */
  projects: Map<string, { at: number; list: unknown[] }>;
  /** Counts the project changes, so a list read across one is not kept. */
  projectChanges: number;
}

/** How long a project list is kept, counted from when its read began. */
export const PROJECTS_TTL_MS = 10_000;

let KEPT = new WeakMap<AppState, Kept>();

function kept(state: AppState): Kept {
  let found = KEPT.get(state);
  if (found === undefined) {
    found = { settings: new Map(), keys: new Map(), generation: 0, projects: new Map(), projectChanges: 0 };
    KEPT.set(state, found);
  }
  return found;
}

/**
 * The project list of workspace `space` as `person` read it less than 10 s ago, if it is kept.
 * It is kept per person, because the engine answers each person with their own rights.
 */
export function keptProjects(state: AppState, space: string, person: string, now: number): unknown[] | null {
  const found = kept(state).projects.get(`${space}\u0000${person}`);
  return found === undefined || now - found.at >= PROJECTS_TTL_MS ? null : found.list;
}

/** The project change count now; pass it to `keepProjects` when the read is done. */
export function projectChanges(state: AppState): number {
  return kept(state).projectChanges;
}

/** Keeps `list` for `person` in workspace `space`, unless a project changed since the read began at count `since`. */
export function keepProjects(
  state: AppState,
  space: string,
  person: string,
  list: unknown[],
  since: number,
  at: number,
): void {
  const memory = kept(state);
  if (since !== memory.projectChanges) return;
  for (const [key, held] of memory.projects) {
    if (at - held.at >= PROJECTS_TTL_MS) memory.projects.delete(key);
  }
  memory.projects.set(`${space}\u0000${person}`, { at, list });
}

/** Forgets every kept project list, after a project write or an engine event. */
export function forgetProjects(state: AppState): void {
  const memory = kept(state);
  memory.projectChanges += 1;
  memory.projects.clear();
}

/** `settings.get` of `key`, read once and then kept until the module writes it. Nothing is kept while it is unset. */
export async function keptSetting<S extends z.ZodType>(
  state: AppState,
  key: string,
  schema: S,
): Promise<z.output<S> | undefined> {
  const memory = kept(state);
  if (memory.settings.has(key)) return memory.settings.get(key) as z.output<S>;
  const since = memory.generation;
  const value = await settings.get(state.db().sql, key, schema);
  if (value !== null && value !== undefined && since === memory.generation) memory.settings.set(key, value);
  return value;
}

/** Forgets the kept value of setting `key`, which was just written. */
export function forgetSetting(state: AppState, key: string): void {
  const memory = kept(state);
  memory.generation += 1;
  memory.settings.delete(key);
}

export function cachedSession(engine: string): string | null {
  return SESSION !== null && SESSION[0] === engine ? SESSION[1] : null;
}

export function keepSession(engine: string, token: string): void {
  SESSION = [engine, token];
}

/** The 503 answered while there is no engine to talk to. */
export function notSetUp(message: string): OmzError {
  return OmzError.domain(503, "tasks_not_set_up", message, NOT_SET_UP_HINT);
}

function systemAccount(error: unknown): OmzError {
  return OmzError.domain(
    503,
    "tasks_not_set_up",
    `the task engine's system account cannot sign in: ${display(error)}`,
    "The engine was set up by someone else. Point Tasks at an empty engine, or adopt it with its system password.",
  );
}

/**
 * The system account's session, one sign-in at a time (`SIGNING_IN`).
 * A session another call got while this one waited is used, unless it is `seen`: the one this call
 * had before, which the engine refused. Otherwise it signs in, or signs up on a new engine.
 */
export async function systemSession(
  kaneo: Kaneo,
  seen: string | null,
  password: () => Promise<string>,
): Promise<string> {
  return SIGNING_IN.with(async () => {
    const engine = kaneo.root();
    const cached = cachedSession(engine);
    if (cached !== null && cached !== seen) {
      return cached;
    }
    const pw = await password();
    let token: string;
    try {
      token = await kaneo.signIn(SYSTEM_EMAIL, pw);
    } catch (error) {
      if (!isUnauthorized(error)) throw error;
      try {
        token = await kaneo.signUp(SYSTEM_NAME, SYSTEM_EMAIL, pw);
      } catch (refusal) {
        throw systemAccount(refusal);
      }
    }
    keepSession(engine, token);
    return token;
  });
}

/** The name of the secret with a person's engine API key. */
export function keySecret(person: string): string {
  return `key:${person}`;
}

/** A connected engine. */
export class Bridge {
  kaneo: Kaneo;
  workspace: string;
  private readonly managed: boolean;

  constructor(kaneo: Kaneo, workspaceId: string, managed: boolean) {
    this.kaneo = kaneo;
    this.workspace = workspaceId;
    this.managed = managed;
  }

  /** The system account's session, signing in when there is none. */
  private async session(state: AppState): Promise<string> {
    const token = cachedSession(this.kaneo.root());
    if (token !== null) {
      return token;
    }
    return this.signIn(state);
  }

  /** A new session of the system account, which is made on an engine nobody signed up to yet. */
  private async signIn(state: AppState): Promise<string> {
    const seen = cachedSession(this.kaneo.root());
    return systemSession(this.kaneo, seen, () => ensureSecret(state, ID, SYSTEM_PASSWORD));
  }

  /** Runs `call` as the system account, signing in again once when its session ended. */
  async admin(state: AppState, call: Call): Promise<unknown> {
    const token = await this.session(state);
    try {
      return await this.kaneo.run(call, token);
    } catch (error) {
      if (!isUnauthorized(error)) throw error;
    }
    const again = await this.signIn(state);
    return this.kaneo.run(call, again);
  }

  /**
   * Runs `call` as `person` with their own key.
   * The key is minted first when needed, and again once when the engine refuses it.
   */
  async asPerson(state: AppState, person: string, call: Call): Promise<unknown> {
    const key = await this.key(state, person, null);
    try {
      return await this.kaneo.run(call, key);
    } catch (error) {
      if (!isUnauthorized(error)) throw error;
    }
    const fresh = await this.key(state, person, key);
    return this.kaneo.run(call, fresh);
  }

  /**
   * The person's key; a new one when the kept one is `refused`.
   * The key read last stays in memory, so a request reads and decrypts it once at most.
   * A refused key is read again from the secrets, as another call may have minted a new one.
   */
  private async key(state: AppState, person: string, refused: string | null): Promise<string> {
    const name = keySecret(person);
    const memory = kept(state);
    const usable = (key: string | null): string | null => (key !== null && key !== refused ? key : null);
    const remember = (key: string, since: number): string => {
      if (since === memory.generation) memory.keys.set(person, key);
      return key;
    };
    const inMemory = usable(memory.keys.get(person) ?? null);
    if (inMemory !== null) {
      return inMemory;
    }
    const since = memory.generation;
    const stored = usable(await secret(state, ID, name));
    if (stored !== null) {
      return remember(stored, since);
    }
    return MINTING.with(async () => {
      const again = memory.generation;
      const minted = usable(await secret(state, ID, name));
      if (minted !== null) {
        return remember(minted, again);
      }
      const user = await people.ensure(state, this, person);
      const key = await this.mint(state, user);
      await putSecret(state, ID, name, key);
      await people.keyReady(state, person);
      return remember(key, again);
    });
  }

  /** A short session as engine user `user`. */
  private async impersonate(state: AppState, user: string): Promise<string> {
    const token = await this.session(state);
    try {
      return await this.kaneo.impersonate(token, user);
    } catch (error) {
      if (!isUnauthorized(error)) throw error;
    }
    const again = await this.signIn(state);
    return this.kaneo.impersonate(again, user);
  }

  /** A new API key of engine user `user`, made in a short session as them. */
  private async mint(state: AppState, user: string): Promise<string> {
    const session = await this.impersonate(state, user);
    let made: unknown;
    let failure: { error: unknown } | null = null;
    try {
      made = await this.kaneo.run(Call.post(["auth", "api-key", "create"], { name: KEY_NAME }), session);
    } catch (error) {
      failure = { error };
    }
    await this.signOut(session);
    if (failure !== null) throw failure.error;
    const key = text(made, "key");
    if (key === "") {
      throw engineError("the task engine made no API key");
    }
    try {
      await this.unlimit(state, text(made, "id"));
    } catch (error) {
      log.warn("a minted task engine key keeps the engine's rate limit", { error: display(error) });
    }
    return key;
  }

  private async signOut(session: string): Promise<void> {
    try {
      await this.kaneo.run(Call.post(["auth", "sign-out"], {}), session);
    } catch (error) {
      log.debug("the minting session did not sign out; it ends within the hour", { error: display(error) });
    }
  }

  /** Lifts the engine's per-key rate limit off key `id`, which the engine's API does not allow. */
  private async unlimit(state: AppState, id: string): Promise<void> {
    let url: string | null;
    if (this.managed) {
      const server = engines.serverConnection(state);
      const database = await engines.engineDatabase(state, ID);
      const found = database === null ? null : database.url(server);
      url = found === null || found === undefined ? null : found.toString();
    } else {
      url = await secret(state, ID, ENGINE_DATABASE);
    }
    if (url === null) {
      log.debug("no engine database to lift the key rate limit in");
      return;
    }
    const connection = postgres(url, { max: 1, onnotice: () => undefined });
    try {
      await connection.unsafe("UPDATE apikey SET rate_limit_enabled = false WHERE id = $1", [id]);
    } catch (error) {
      await connection.end({ timeout: 0 }).catch(() => undefined);
      throw OmzError.from(error);
    }
    try {
      await connection.end();
    } catch (error) {
      throw OmzError.from(error);
    }
  }

  async ensureWorkspace(state: AppState): Promise<string> {
    const pool = state.db().sql;
    const engine = this.kaneo.root();
    const stored = await keptSetting(state, WORKSPACE_SETTING, WorkspaceSchema);
    if (stored !== null && stored !== undefined && stored.engine === engine) {
      return stored.id;
    }
    const id = (await this.findWorkspace(state)) ?? (await this.makeWorkspace(state));
    await this.admin(
      state,
      Call.post(["auth", "organization", "update-role"], {
        roleName: "member",
        organizationId: id,
        data: { permission: memberPermissions() },
      }),
    );
    const made: Workspace = { engine, id };
    await settings.set(pool, WORKSPACE_SETTING, made);
    forgetSetting(state, WORKSPACE_SETTING);
    return id;
  }

  private async makeWorkspace(state: AppState): Promise<string> {
    await this.admin(
      state,
      Call.post(["auth", "organization", "create"], { name: WORKSPACE_NAME, slug: WORKSPACE_SLUG }),
    );
    const id = await this.findWorkspace(state);
    if (id === null) {
      throw engineError("the task engine made no workspace");
    }
    return id;
  }

  private async findWorkspace(state: AppState): Promise<string | null> {
    const list = await this.admin(state, Call.get(["workspace"]).what("workspace"));
    const found = items(list).find((one) => text(one, "slug") === WORKSPACE_SLUG);
    if (found === undefined) return null;
    const id = text(found, "id");
    return id === "" ? null : id;
  }
}

/** The engine the module runs or adopted, ready for calls. */
export async function connect(state: AppState): Promise<Bridge> {
  const endpoint = await keptSetting(state, ENDPOINT_SETTING, EndpointSchema);
  if (endpoint === null || endpoint === undefined) {
    throw notSetUp("the task engine has not started yet");
  }
  return bootstrap(state, endpoint);
}

/** Signs in the system account (making it on a new engine), and finds or makes the workspace. */
export async function bootstrap(state: AppState, endpoint: Endpoint): Promise<Bridge> {
  const kaneo = new Kaneo(state.http(), endpoint.url, endpoint.origin);
  const bridge = new Bridge(kaneo, "", endpoint.managed);
  bridge.workspace = await bridge.ensureWorkspace(state);
  return bridge;
}

/** The engine workspace last set up, if any. */
export async function workspace(state: AppState): Promise<string | null> {
  const stored = await settings.get(state.db().sql, WORKSPACE_SETTING, WorkspaceSchema);
  return stored === null || stored === undefined ? null : stored.id;
}

/**
 * Waits until the engine answers its health check. `signal` (the request of a handler that awaits this inline)
 * stops the wait and the check under way when it aborts, as dropping the Rust future did.
 */
export async function waitHealthy(state: AppState, endpoint: Endpoint, signal: AbortSignal | null = null): Promise<void> {
  const kaneo = new Kaneo(state.http(), endpoint.url, endpoint.origin);
  const deadline = performance.now() + HEALTH_WAIT_MS;
  const check = (): Promise<boolean> => (signal === null ? kaneo.healthy() : whileConnected(signal, () => kaneo.healthy()));
  while (!(await check())) {
    if (signal?.aborted) {
      throw signal.reason;
    }
    if (performance.now() > deadline) {
      throw notSetUp("the task engine did not become healthy");
    }
    await sleep(1000, signal);
  }
}

/** `tokio::time::sleep`, cut short (rejecting with the abort reason) when `signal` aborts. */
function sleep(ms: number, signal: AbortSignal | null): Promise<void> {
  if (signal === null) {
    return Bun.sleep(ms);
  }
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const aborted = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", aborted);
      resolve();
    }, ms);
    signal.addEventListener("abort", aborted, { once: true });
  });
}

/**
 * What a workspace member may do: everything on projects, tasks and labels but delete projects.
 * The engine's default member may not assign or delete tasks.
 */
export function memberPermissions(): Record<string, string[]> {
  return {
    organization: [],
    member: [],
    invitation: [],
    team: [],
    ac: ["read"],
    project: ["create", "read", "update"],
    task: ["create", "read", "update", "delete", "assign"],
    label: ["create", "read", "update", "delete"],
    workspace: ["read"],
  };
}

/** An error's `Display` text. */
function display(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

