import { randomBytes } from "node:crypto";

import { type AppState, logger, MultipartForm, MultipartPart, OmzError, parseJson, readValue } from "../../core/index.ts";
import {
  type RequestBuilder,
  authenticatedRequest,
  ensureUp,
  unauthenticatedRequest,
  upstream,
} from "./api.ts";
import type { Account } from "./storage.ts";

const log = logger("omz_chat::zulip");

/** A JSON value as `serde_json::Value` holds it. */
export type JsonValue = unknown;

/** Form fields; sent sorted by key, as a Rust `BTreeMap` serializes them. */
export type FormFields = Map<string, string> | Record<string, string> | Iterable<readonly [string, string]>;

export interface FetchedKey {
  email: string;
  apiKey: string;
}

/** The realm name the server reports; `signal` aborts the call when the handler's client goes away. */
export async function serverRealmName(state: AppState, signal?: AbortSignal): Promise<string | null> {
  const request = (await unauthenticatedRequest(state, "GET", "/api/v1/server_settings")).abortOn(signal);
  const response = await send(request);
  if (response.status === 404) {
    return null;
  }
  const [status, value] = await responseValue(response);
  ensureSuccess(status, value);
  return asStr(field(value, "realm_name"));
}

export async function fetchApiKey(state: AppState, email: string, password: string): Promise<FetchedKey> {
  const request = await unauthenticatedRequest(state, "POST", "/api/v1/fetch_api_key");
  const fields = sortedFields({ username: email, password });
  const [, value] = await jsonResponse(await send(request.form(fields)));
  const apiKey = asStr(field(value, "api_key"));
  if (apiKey === null) {
    throw apiError("Zulip did not return an API key");
  }
  return { email: asStr(field(value, "email")) ?? email, apiKey };
}

export async function createUser(
  state: AppState,
  owner: Account,
  email: string,
  name: string,
  password: string,
): Promise<bigint> {
  const fields = sortedFields({ email, full_name: name, password });
  const request = await authenticatedRequest(state, owner, "POST", "/api/v1/users", null);
  const [, value] = await jsonResponse(await send(request.form(fields)));
  const userId = asI64(field(value, "user_id"));
  if (userId === null) {
    throw apiError("Zulip did not return the new user id");
  }
  return userId;
}

export async function setRole(state: AppState, owner: Account, userId: bigint, role: number): Promise<void> {
  const fields = sortedFields({ role: String(role) });
  const request = await authenticatedRequest(state, owner, "PATCH", `/api/v1/users/${userId}`, null);
  await jsonResponse(await send(request.form(fields)));
}

export async function deactivateUser(state: AppState, owner: Account, userId: bigint): Promise<void> {
  const request = await authenticatedRequest(state, owner, "DELETE", `/api/v1/users/${userId}`, null);
  await jsonResponse(await send(request));
}

/** A Zulip user found by email. */
export interface ZulipUser {
  userId: bigint;
  isActive: boolean;
}

/** The user that holds `email`, deactivated ones included; `null` when Zulip has none. */
export async function userByEmail(state: AppState, owner: Account, email: string): Promise<ZulipUser | null> {
  const path = `/api/v1/users/${encodeURIComponent(email)}`;
  const request = await authenticatedRequest(state, owner, "GET", path, null);
  const [status, value] = await responseValue(await send(request));
  // Zulip answers "No such user" with a 400.
  if (status === 400) return null;
  ensureSuccess(status, value);
  const user = field(value, "user");
  const userId = asI64(field(user, "user_id"));
  if (userId === null) {
    throw apiError("Zulip did not return the user id");
  }
  return { userId, isActive: field(user, "is_active") === true };
}

export async function reactivateUser(state: AppState, owner: Account, userId: bigint): Promise<void> {
  const request = await authenticatedRequest(state, owner, "POST", `/api/v1/users/${userId}/reactivate`, null);
  await jsonResponse(await send(request));
}

export async function setFullName(state: AppState, owner: Account, userId: bigint, name: string): Promise<void> {
  const fields = sortedFields({ full_name: name });
  const request = await authenticatedRequest(state, owner, "PATCH", `/api/v1/users/${userId}`, null);
  await jsonResponse(await send(request.form(fields)));
}

export async function setCurrentAvatar(
  state: AppState,
  account: Account,
  bytes: Uint8Array,
  contentType: string,
): Promise<void> {
  let part: MultipartPart;
  try {
    part = MultipartPart.bytes(bytes).fileName(avatarFileName(contentType)).mimeStr(contentType);
  } catch (error) {
    throw upstream(error);
  }
  const form = new MultipartForm().part("file", part);
  const request = await authenticatedRequest(state, account, "POST", "/api/v1/users/me/avatar", null);
  await jsonResponse(await send(request.multipart(form)));
}

export function avatarFileName(contentType: string): string {
  switch (contentType) {
    case "image/png":
      return "avatar.png";
    case "image/jpeg":
      return "avatar.jpg";
    case "image/gif":
      return "avatar.gif";
    case "image/webp":
      return "avatar.webp";
    default:
      return "avatar";
  }
}

export async function sendJson(request: RequestBuilder, body: JsonValue): Promise<[number, JsonValue]> {
  return jsonResponse(await send(request.json(body)));
}

export async function sendForm(request: RequestBuilder, fields: FormFields): Promise<[number, JsonValue]> {
  return jsonResponse(await send(request.form(sortedFields(fields))));
}

/** The status and JSON body of a Zulip answer, failing with `chat_starting` while Zulip starts. */
export async function responseValue(response: Response): Promise<[number, JsonValue]> {
  const checked = ensureUp(response);
  const status = checked.status;
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await checked.arrayBuffer());
  } catch (error) {
    throw upstream(error);
  }
  let value: JsonValue;
  try {
    // `serde_json::from_slice::<Value>`: sorted keys, exact integers, `F64` for `1.0`, serde's rejections.
    value = jsonFromSlice(bytes);
  } catch (error) {
    throw OmzError.json(error);
  }
  return [status, value];
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** `serde_json::from_slice::<Value>`: text that is UTF-8 takes core's `parseJson`, any other bytes its byte reader. */
export function jsonFromSlice(bytes: Uint8Array): unknown {
  let text: string;
  try {
    text = strictUtf8.decode(bytes);
  } catch {
    return readValue(bytes);
  }
  return parseJson(text);
}

export async function jsonResponse(response: Response): Promise<[number, JsonValue]> {
  const [status, value] = await responseValue(response);
  ensureSuccess(status, value);
  return [status, value];
}

export function ensureSuccess(status: number, value: JsonValue): void {
  if (isSuccess(status) && asStr(field(value, "result")) !== "error") {
    return;
  }
  throw apiError(asStr(field(value, "msg")) ?? "Zulip rejected the request");
}

export function apiError(message: string): OmzError {
  return OmzError.domain(502, "chat_upstream_rejected", message, "Check the chat service response and retry.");
}

/** 32 random bytes as unpadded URL-safe base64. */
export function randomPassword(): string {
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(randomBytes(32));
  } catch (error) {
    throw randomnessError(error);
  }
  return Buffer.from(bytes).toString("base64url");
}

/** `StatusCode::is_success`: 200 to 299. */
export function isSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}

/** Form fields as `[key, value]` pairs sorted by key, as `serde_urlencoded` writes a `BTreeMap`. */
export function sortedFields(fields: FormFields): [string, string][] {
  const entries: [string, string][] =
    fields instanceof Map || isIterable(fields)
      ? Array.from(fields as Iterable<readonly [string, string]>, ([key, value]) => [key, value])
      : Object.entries(fields);
  const unique = new Map<string, string>();
  for (const [key, value] of entries) {
    unique.set(key, value);
  }
  return [...unique.entries()].toSorted(([a], [b]) => compareBytes(a, b));
}

async function send(request: RequestBuilder): Promise<Response> {
  try {
    return await request.send();
  } catch (error) {
    throw upstream(error);
  }
}

/** `Value::get(key)`: the member of a JSON object, `undefined` for anything else. */
function field(value: JsonValue, key: string): JsonValue {
  if (value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, key)) {
    return (value as Record<string, JsonValue>)[key];
  }
  return undefined;
}

function asStr(value: JsonValue): string | null {
  return typeof value === "string" ? value : null;
}

/** `Value::as_i64`: an integer within the i64 range, exact (a `bigint`). A float (`F64`, as `5.0`) is not one. */
function asI64(value: JsonValue): bigint | null {
  if (typeof value === "number") return Number.isInteger(value) && value >= -(2 ** 63) && value < 2 ** 63 ? BigInt(value) : null;
  if (value !== null && typeof value === "object" && JSON.isRawJSON(value)) {
    const text = JSON.stringify(value);
    if (!/^-?\d+$/.test(text)) return null;
    const big = BigInt(text);
    return big >= I64_MIN && big <= I64_MAX ? big : null;
  }
  return null;
}

const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;

function isIterable(value: unknown): value is Iterable<unknown> {
  return value !== null && typeof value === "object" && Symbol.iterator in value;
}

/** Orders strings by their UTF-8 bytes, as Rust orders `String` keys. */
function compareBytes(a: string, b: string): number {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return Buffer.compare(left, right);
}

function randomnessError(source: unknown): OmzError {
  log.error("chat account password generation failed", { error: source instanceof Error ? `${source.name}: ${source.message}` : String(source) });
  return OmzError.domain(
    500,
    "chat_randomness_failed",
    "could not create a chat account password",
    "Check the server's operating system randomness source.",
  );
}
