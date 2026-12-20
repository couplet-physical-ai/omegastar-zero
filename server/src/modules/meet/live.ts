// Who is in which call now, from Jicofo's REST port, and whether the bridge is healthy.

import { F64, type HttpClient, parseJson, type SocketAddr } from "../../core/index.ts";

/** How long a call to the pod may take, in milliseconds. */
const QUICK = 3000;
/** The MUC domain rooms live under. */
const MUC = "@muc.meet.jitsi";
const U32_MAX = 4294967295;

/**
 * A JSON value as core's `parseJson` holds a `serde_json::Value`: keys sorted, integers exact (big ones as raw
 * JSON), numbers with a fraction or exponent as `F64`.
 */
export type Json = unknown;

/** `Value::as_object`: a JSON object, not an `F64` or a raw big integer (which are JS objects too). */
function isObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof F64) &&
    !JSON.isRawJSON(value)
  );
}

/** Orders keys as `BTreeMap<String, _>` does: by their UTF-8 bytes. */
function byteOrder(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

/** Participants per room name, from Jicofo's `/debug?full=true`, in the order of a `BTreeMap`. */
export function conferences(debug: unknown): Map<string, number> {
  const rooms = isObject(debug) ? debug["focus_manager"] : undefined;
  const found: Array<[string, number]> = [];
  if (!isObject(rooms)) {
    return new Map();
  }
  for (const [jid, room] of Object.entries(rooms)) {
    if (!jid.endsWith(MUC)) {
      continue;
    }
    const name = jid.slice(0, jid.length - MUC.length);
    const chatRoom = isObject(room) ? room["chat_room"] : undefined;
    const members = isObject(chatRoom) ? chatRoom["members"] : undefined;
    const count = isObject(members)
      ? Object.keys(members).filter((nick) => nick !== "focus").length
      : 0;
    found.push([name, Math.min(count, U32_MAX)]);
  }
  found.sort(([left], [right]) => byteOrder(left, right));
  return new Map(found);
}

/** Rust's `format!("http://{addr}{path}")`: the address as `SocketAddr` displays it. */
function url(addr: SocketAddr | string, path: string): string {
  return `http://${addr.toString()}${path}`;
}

/** A GET that gives up, body included, after {@link QUICK}, as reqwest's per-request timeout does. */
function get(http: HttpClient, addr: SocketAddr | string, path: string, signal?: AbortSignal): Promise<Response> {
  return http.fetch(url(addr, path), signal === undefined ? { method: "GET", timeoutMs: QUICK } : { method: "GET", timeoutMs: QUICK, signal });
}

/**
 * The JSON at `http://<addr><path>`, when it answers 200 in time.
 * `undefined` stands for Rust's `None`, so a body of `null` stays apart from no answer. An aborted `signal`
 * gives up the call.
 */
export async function fetch(
  http: HttpClient,
  addr: SocketAddr | string,
  path: string,
  signal?: AbortSignal,
): Promise<Json | undefined> {
  try {
    const response = await get(http, addr, path, signal);
    if (!response.ok) {
      return undefined;
    }
    // reqwest's `json()`: the body bytes through `serde_json::from_slice`, so bad UTF-8 or a BOM fails.
    const bytes = await response.arrayBuffer();
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return parseJson(text);
  } catch {
    return undefined;
  }
}

/**
 * Whether `http://<addr><path>` answers 200 in time. `signal` (a handler's request, aborted when its client goes
 * away) cancels the call as dropping the Rust future did.
 */
export async function answers(
  http: HttpClient,
  addr: SocketAddr | string,
  path: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const response = await get(http, addr, path, signal);
    response.body?.cancel().catch(() => undefined);
    return response.ok;
  } catch {
    return false;
  }
}
