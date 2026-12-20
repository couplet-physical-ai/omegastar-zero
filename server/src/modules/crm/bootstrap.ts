/**
 * The CRM engine's first run.
 * OMZ makes Twenty's one workspace and its API key through Twenty's GraphQL API (`/metadata`).
 * It keeps the key with the module's secrets. The key is never logged and never leaves the server.
 *
 * Twenty takes a sign-up only while it has no workspace (`IS_MULTIWORKSPACE_ENABLED=false`).
 * So after this nobody else can sign up, and nobody outside the cluster reaches it anyway.
 *
 * A second run signs in with the kept credentials and makes a new key in the same workspace.
 * That happens when the key is lost, or when the engine is reinstalled on its kept database.
 * Every run then deletes the demo records Twenty puts in a new workspace.
 */

import type { AppState, HttpInit } from "../../core/index.ts";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { putSecret, secret as storedSecret } from "../services/index.ts";
import { OWNER_FIELD } from "./engine.ts";

/** The secrets this file keeps for the `crm` module. */
export const API_KEY = "API_KEY";
export const ADMIN_EMAIL = "ADMIN_EMAIL";
export const ADMIN_PASSWORD = "ADMIN_PASSWORD";
const ID = "crm";

/** The address of the workspace's only member, OMZ itself. Nothing is ever sent to it. */
export const DEFAULT_EMAIL = "crm@omz.invalid";
export const WORKSPACE_NAME = "OMZ";
export const KEY_NAME = "OMZ";
/** Twenty's own name for the role an API key gets every permission from. */
export const ADMIN_ROLE = "Admin";
const KEY_YEARS = 100;

/** What bootstrap needs of an HTTP client: the tree's `HttpClient` or a stand-in. */
export interface Fetcher {
  fetch(url: string, init?: HttpInit): Promise<Response>;
}

/** A step of the bootstrap that Twenty refused or answered with something unexpected. Never carries a token. */
export class BootstrapError extends Error {
  readonly step: string;
  /** Twenty's HTTP status, 0 when it could not be reached. */
  readonly status: number;
  /** Twenty's GraphQL error code, when it gave one. */
  readonly code: string | null;
  /** Twenty's finer error code (`extensions.subCode`, e.g. USER_ALREADY_EXISTS or INVALID_INPUT), when it gave one. */
  readonly subCode: string | null;
  constructor(step: string, status: number, code: string | null, detail: string, subCode: string | null = null) {
    super(`the CRM engine refused ${step}${status === 0 ? "" : ` (${status}${code === null ? "" : ` ${code}`})`}${detail === "" ? "" : `: ${detail}`}`);
    this.name = "BootstrapError";
    this.step = step;
    this.status = status;
    this.code = code;
    this.subCode = subCode;
  }
}

export interface BootstrapOptions {
  /** Where the server reaches Twenty, such as `http://10.43.0.12:3000`. */
  base: string;
  /** The origin Twenty knows itself by (`SERVER_URL`), which its login-token exchange checks. */
  origin: string;
  email: string;
  password: string;
  http: Fetcher;
  signal?: AbortSignal | undefined;
  /** Now, for the key's expiry. */
  now?: Date;
}

export interface Bootstrapped {
  apiKey: string;
  apiKeyId: string;
  workspaceId: string;
}

interface GraphQlError {
  message?: string;
  extensions?: { code?: string; subCode?: string };
}

const short = (text: string): string => (text.length > 200 ? `${text.slice(0, 200)}…` : text);

/** One GraphQL call to Twenty's `/metadata`, as `token` when given. */
async function call<T>(options: Pick<BootstrapOptions, "base" | "http" | "signal">, step: string, query: string, variables: Record<string, unknown>, token: string | null): Promise<T> {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
  if (token !== null) headers["authorization"] = `Bearer ${token}`;
  let response: Response;
  try {
    response = await options.http.fetch(`${options.base}/metadata`, {
      method: "POST",
      headers,
      body: JSON.stringify({ query, variables }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    if (options.signal?.aborted === true) throw options.signal.reason;
    throw new BootstrapError(step, 0, null, error instanceof Error ? error.message : String(error));
  }
  type Answer = { data?: Record<string, unknown> | null; errors?: GraphQlError[] };
  const parsed = (await response.json().catch(() => null)) as Answer | null;
  const first = parsed?.errors?.[0];
  if (first !== undefined) throw new BootstrapError(step, response.status, first.extensions?.code ?? null, short(first.message ?? ""), first.extensions?.subCode ?? null);
  if (!response.ok || parsed?.data === undefined || parsed.data === null) throw new BootstrapError(step, response.status, null, "");
  return parsed.data as T;
}

interface TokenPair {
  accessOrWorkspaceAgnosticToken: { token: string };
}

interface Available {
  tokens: TokenPair;
  availableWorkspaces: { availableWorkspacesForSignIn: { id: string; loginToken: string | null }[] };
}

const AVAILABLE = "tokens { accessOrWorkspaceAgnosticToken { token } } availableWorkspaces { availableWorkspacesForSignIn { id loginToken } }";

export const SIGN_UP = `mutation OmzSignUp($email: String!, $password: String!) { signUp(email: $email, password: $password) { ${AVAILABLE} } }`;
export const SIGN_IN = `mutation OmzSignIn($email: String!, $password: String!) { signIn(email: $email, password: $password) { ${AVAILABLE} } }`;
export const NEW_WORKSPACE =
  "mutation OmzNewWorkspace($input: SignUpInNewWorkspaceInput) { signUpInNewWorkspace(input: $input) { loginToken { token } workspace { id } } }";
export const LOGIN_TOKEN =
  "mutation OmzLoginToken($email: String!, $password: String!, $origin: String!) { getLoginTokenFromCredentials(email: $email, password: $password, origin: $origin) { loginToken { token } } }";
export const TOKENS =
  "mutation OmzTokens($loginToken: String!, $origin: String!) { getAuthTokensFromLoginToken(loginToken: $loginToken, origin: $origin) { tokens { accessOrWorkspaceAgnosticToken { token } } } }";
export const CURRENT_WORKSPACE = "query OmzWorkspace { currentWorkspace { id activationStatus } }";
export const ACTIVATE = "mutation OmzActivate($data: ActivateWorkspaceInput!) { activateWorkspace(data: $data) { id activationStatus } }";
export const ROLES = "query OmzRoles { getApiKeyRoles { id label } }";
export const CREATE_KEY = "mutation OmzCreateKey($input: CreateApiKeyInput!) { createApiKey(input: $input) { id } }";
export const KEY_TOKEN =
  "mutation OmzKeyToken($apiKeyId: UUID!, $expiresAt: String!) { generateApiKeyToken(apiKeyId: $apiKeyId, expiresAt: $expiresAt) { token } }";

/** The person's workspace-agnostic token and the workspaces they may sign in to: a sign-up, or a sign-in once they exist. */
async function account(options: BootstrapOptions): Promise<Available> {
  const credentials = { email: options.email, password: options.password };
  try {
    return (await call<{ signUp: Available }>(options, "the sign-up", SIGN_UP, credentials, null)).signUp;
  } catch (error) {
    if (!(error instanceof BootstrapError) || error.status === 0) throw error;
    // Refused input (Twenty's password rule, a bad email): signing in cannot help, so the sign-up's own error stands.
    if (error.code === "BAD_USER_INPUT" || error.subCode === "INVALID_INPUT") throw error;
    try {
      return (await call<{ signIn: Available }>(options, "the sign-in", SIGN_IN, credentials, null)).signIn;
    } catch (second) {
      // The person exists, so the sign-in's refusal is the one to report; otherwise the sign-up's.
      throw error.subCode === "USER_ALREADY_EXISTS" ? second : error;
    }
  }
}

/** Makes (or finds) the workspace and a new API key with Twenty's admin role. */
export async function bootstrap(options: BootstrapOptions): Promise<Bootstrapped> {
  const found = await account(options);
  let loginToken = found.availableWorkspaces.availableWorkspacesForSignIn.find((one) => typeof one.loginToken === "string" && one.loginToken !== "")?.loginToken ?? null;
  if (loginToken === null) {
    try {
      const made = await call<{ signUpInNewWorkspace: { loginToken: { token: string } } }>(
        options,
        "the workspace",
        NEW_WORKSPACE,
        { input: { displayName: WORKSPACE_NAME } },
        found.tokens.accessOrWorkspaceAgnosticToken.token,
      );
      loginToken = made.signUpInNewWorkspace.loginToken.token;
    } catch (error) {
      // The workspace exists (one only): sign in to it with the kept credentials.
      if (!(error instanceof BootstrapError) || error.status === 0) throw error;
      const credentials = { email: options.email, password: options.password, origin: options.origin };
      loginToken = (await call<{ getLoginTokenFromCredentials: { loginToken: { token: string } } }>(options, "the sign-in", LOGIN_TOKEN, credentials, null))
        .getLoginTokenFromCredentials.loginToken.token;
    }
  }
  const access = (
    await call<{ getAuthTokensFromLoginToken: { tokens: TokenPair } }>(options, "the sign-in token", TOKENS, { loginToken, origin: options.origin }, null)
  ).getAuthTokensFromLoginToken.tokens.accessOrWorkspaceAgnosticToken.token;
  let workspace = (await call<{ currentWorkspace: { id: string; activationStatus: string } }>(options, "the workspace", CURRENT_WORKSPACE, {}, access)).currentWorkspace;
  if (workspace.activationStatus !== "ACTIVE") {
    workspace = (await call<{ activateWorkspace: { id: string; activationStatus: string } }>(options, "the activation", ACTIVATE, { data: { displayName: WORKSPACE_NAME } }, access)).activateWorkspace;
  }
  const roles = (await call<{ getApiKeyRoles: { id: string; label: string }[] }>(options, "the roles", ROLES, {}, access)).getApiKeyRoles;
  const role = roles.find((one) => one.label === ADMIN_ROLE);
  if (role === undefined) throw new BootstrapError("the roles", 200, null, "no admin role for API keys");
  const expires = new Date(options.now ?? new Date());
  expires.setUTCFullYear(expires.getUTCFullYear() + KEY_YEARS);
  const expiresAt = expires.toISOString();
  const apiKeyId = (
    await call<{ createApiKey: { id: string } }>(options, "the API key", CREATE_KEY, { input: { name: KEY_NAME, expiresAt, roleId: role.id } }, access)
  ).createApiKey.id;
  const apiKey = (await call<{ generateApiKeyToken: { token: string } }>(options, "the API key token", KEY_TOKEN, { apiKeyId, expiresAt }, access)).generateApiKeyToken.token;
  if (!(await keyWorks(options.http, options.base, apiKey, options.signal))) throw new BootstrapError("the API key", 401, null, "the new key does not open the REST API");
  return { apiKey, apiKeyId, workspaceId: workspace.id };
}

/** Twenty's record lists that hold demo records, links before what they link to. */
export const SEED_KINDS = ["noteTargets", "notes", "opportunities", "people", "companies"] as const;

interface Listed {
  data?: Record<string, { id: string; createdBy?: { source?: string } | null }[] | undefined> | null;
  pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } | null;
}

/** One REST call to Twenty with the API key, sent the way `call` sends its GraphQL. */
async function rest(
  http: Fetcher,
  url: string,
  method: string,
  apiKey: string,
  step: string,
  signal?: AbortSignal,
): Promise<Response> {
  const headers = { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${apiKey}` };
  try {
    return await http.fetch(url, { method, headers, ...(signal === undefined ? {} : { signal }) });
  } catch (error) {
    if (signal?.aborted === true) throw signal.reason;
    throw new BootstrapError(step, 0, null, error instanceof Error ? error.message : String(error));
  }
}

/** The ids of the records in one list that Twenty made itself (`createdBy.source` is `SYSTEM`). */
async function seedIds(
  http: Fetcher,
  base: string,
  apiKey: string,
  kind: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const step = `the demo ${kind}`;
  const ids: string[] = [];
  let after: string | null = null;
  for (;;) {
    const query = new URLSearchParams({ limit: "200" });
    if (after !== null) query.set("starting_after", after);
    const response = await rest(http, `${base}/rest/${kind}?${query.toString()}`, "GET", apiKey, step, signal);
    const page = (await response.json().catch(() => null)) as Listed | null;
    if (!response.ok || page === null) throw new BootstrapError(step, response.status, null, "");
    for (const record of page.data?.[kind] ?? []) {
      if (record.createdBy?.source === "SYSTEM") ids.push(record.id);
    }
    const next = page.pageInfo?.hasNextPage === true ? (page.pageInfo.endCursor ?? null) : null;
    // A cursor that does not move would page forever.
    if (next === null || next === "" || next === after) return ids;
    after = next;
  }
}

/**
 * Deletes the demo records Twenty puts in a new workspace (made by `SYSTEM`, with third-party names), so people
 * start with an empty CRM. Records made through the API stay. Safe to run again: a second run deletes nothing.
 * Returns how many records it deleted.
 */
export async function removeSeedRecords(
  http: Fetcher,
  base: string,
  apiKey: string,
  signal?: AbortSignal,
): Promise<number> {
  let removed = 0;
  for (const kind of SEED_KINDS) {
    const step = `the demo ${kind}`;
    for (const id of await seedIds(http, base, apiKey, kind, signal)) {
      const url = `${base}/rest/${kind}/${encodeURIComponent(id)}`;
      const response = await rest(http, url, "DELETE", apiKey, step, signal);
      await response.body?.cancel();
      // 404: already gone, as when a deleted record took its links with it.
      if (response.status === 404) continue;
      if (!response.ok) throw new BootstrapError(step, response.status, null, "");
      removed += 1;
    }
  }
  return removed;
}

/** Whether `apiKey` opens Twenty's REST API: one company, or none, read back. */
export async function keyWorks(http: Fetcher, base: string, apiKey: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const response = await http.fetch(`${base}/rest/companies?limit=1`, {
      headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
      ...(signal === undefined ? {} : { signal }),
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

/** Twenty's password rule (`PASSWORD_REGEX`, auth.util): 8 to 50 characters. */
export const PASSWORD_MAX = 50;

/**
 * The service person's password: 48 hex characters, inside Twenty's 8 to 50. A kept password that breaks the rule
 * (the 64 characters of a generic engine secret) never made a Twenty person, so it is replaced.
 */
async function adminPassword(app: AppState): Promise<string> {
  const kept = await storedSecret(app, ID, ADMIN_PASSWORD);
  if (kept !== null && kept.length >= 8 && kept.length <= PASSWORD_MAX) return kept;
  const made = randomBytes(24).toString("hex");
  await putSecret(app, ID, ADMIN_PASSWORD, made);
  return made;
}

/**
 * Makes sure the module holds a working API key.
 * It keeps a key that opens the REST API. Otherwise it bootstraps Twenty at `base` and keeps the new key.
 * The credentials are made the first time and kept.
 * Every run then removes Twenty's demo records, so the next run cleans up a first install that stopped halfway.
 * Answers whether it kept a new key.
 */
export async function ensureApiKey(app: AppState, base: string, origin: string, signal?: AbortSignal): Promise<boolean> {
  let apiKey = await storedSecret(app, ID, API_KEY);
  let renewed = false;
  if (apiKey === null || !(await keyWorks(app.http(), base, apiKey, signal))) {
    let email = await storedSecret(app, ID, ADMIN_EMAIL);
    if (email === null) {
      email = DEFAULT_EMAIL;
      await putSecret(app, ID, ADMIN_EMAIL, email);
    }
    const password = await adminPassword(app);
    const made = await bootstrap({ base, origin, email, password, http: app.http(), signal });
    apiKey = made.apiKey;
    await putSecret(app, ID, API_KEY, apiKey);
    renewed = true;
  }
  await removeSeedRecords(app.http(), base, apiKey, signal);
  await ensureOwnerFields(app.http(), base, apiKey, signal);
  return renewed;
}

/** Twenty's objects that get the owner field: companies, and opportunities (OMZ's deals). */
export const OWNER_OBJECTS = ["company", "opportunity"] as const;
export const OWNER_LABEL = "Owner (OMZ person)";
const OWNER_DESCRIPTION = "The OMZ person who owns this record (an OMZ person id). Written by OMZ.";

/**
 * Twenty refuses a data model change while a new workspace's deferred schema work still runs.
 * It answers CONFLICT with this code for a few seconds after activation.
 * The change may be sent again once that work is done.
 */
export const SCHEMA_BUSY = "DEFERRED_WORKSPACE_MIGRATION_ACTIONS_IN_PROGRESS";

/** How long ensureOwnerFields waits out SCHEMA_BUSY, and how often it asks again. */
export interface Settle {
  totalMs: number;
  stepMs: number;
}
const SETTLE: Settle = { totalMs: 120_000, stepMs: 2_000 };

/** Every object with its fields' names. Without `paging` Twenty answers only the first 10 of its about 40 objects. */
export const OBJECTS = "query OmzObjects { objects(paging: { first: 200 }) { edges { node { id nameSingular fieldsList { name } } } } }";
export const CREATE_FIELD = "mutation OmzOwnerField($input: CreateOneFieldMetadataInput!) { createOneField(input: $input) { id name type } }";

interface ObjectNode {
  id: string;
  nameSingular: string;
  fieldsList: { name: string }[];
}

/** Twenty's company and opportunity objects, each with whether it has the owner field. */
async function ownerObjects(options: Pick<BootstrapOptions, "base" | "http" | "signal">, apiKey: string): Promise<Map<string, { id: string; has: boolean }>> {
  const answer = await call<{ objects: { edges: { node: ObjectNode }[] } }>(options, "the objects", OBJECTS, {}, apiKey);
  const found = new Map<string, { id: string; has: boolean }>();
  for (const { node } of answer.objects.edges) {
    if ((OWNER_OBJECTS as readonly string[]).includes(node.nameSingular)) {
      found.set(node.nameSingular, { id: node.id, has: node.fieldsList.some((field) => field.name === OWNER_FIELD) });
    }
  }
  for (const name of OWNER_OBJECTS) {
    if (!found.has(name)) throw new BootstrapError("the objects", 200, null, `no ${name} object`);
  }
  return found;
}

/**
 * Makes sure Twenty's companies and opportunities have the custom field that holds their owner.
 * The field (`OWNER_FIELD`) is a UUID, an OMZ person's id, and starts empty; Twenty's metadata API makes it, called
 * with the workspace API key.
 * Twenty's own owner fields point elsewhere.
 *
 * A field that is there already stays as it is.
 * So every install and every pass of the engine's tick may call this.
 * An engine installed before owners existed gets the field on its first pass after the update.
 * Custom fields are part of Twenty's free edition.
 *
 * Right after a workspace is activated, Twenty refuses data model changes for a few seconds (SCHEMA_BUSY).
 * This waits that out, up to `settle.totalMs`.
 * Returns how many fields it made.
 */
export async function ensureOwnerFields(http: Fetcher, base: string, apiKey: string, signal?: AbortSignal, settle: Settle = SETTLE): Promise<number> {
  const options = { base, http, signal };
  const objects = await ownerObjects(options, apiKey);
  const deadline = Date.now() + settle.totalMs;
  let made = 0;
  for (const name of OWNER_OBJECTS) {
    const object = objects.get(name);
    if (object === undefined || object.has) continue;
    const field = { objectMetadataId: object.id, name: OWNER_FIELD, label: OWNER_LABEL, description: OWNER_DESCRIPTION, type: "UUID", isNullable: true, icon: "IconUser" };
    for (;;) {
      try {
        await call(options, "the owner field", CREATE_FIELD, { input: { field } }, apiKey);
        made += 1;
        break;
      } catch (error) {
        if (!(error instanceof BootstrapError) || error.status === 0) throw error;
        // Twenty asks for the change again once its deferred schema work is done: wait, within the bound.
        if (error.subCode === SCHEMA_BUSY && Date.now() < deadline) {
          await delay(settle.stepMs, undefined, signal === undefined ? {} : { signal });
          continue;
        }
        // Another pass may have made it meanwhile (Twenty refuses the second one): then it is there, as wanted.
        if ((await ownerObjects(options, apiKey)).get(name)?.has !== true) throw error;
        break;
      }
    }
  }
  return made;
}
