// How Docs calls the server.
// It uses the app's own transport, api/client.ts: same-origin fetch on the web, the pinned Rust client in the Tauri app.
// Docs adds the error body (retry hints, `can_widen`), timing, and a timeout.
// A failed call is a ConnectError: the app's ApiError with the body and timing kept.
// Code that catches ApiError catches these too.

import { activeTransport, ApiError } from "../../../api/client";

export type Service = "docs";
export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface Reply {
  status: number;
  /** JSON when the server sent JSON, else the text. */
  body: unknown;
  contentType: string;
  ms: number;
}

interface ErrorInit {
  status?: number;
  code?: string;
  message?: string;
  hint?: string;
  body?: unknown;
  ms?: number;
  /** The server's `error.fields`: body field name to message. */
  fields?: Record<string, string>;
}

/** What a failed call looks like everywhere: the page, the log. status 0 = no answer. */
export class ConnectError extends ApiError {
  body: unknown;
  ms: number;
  constructor(e: ErrorInit) {
    super(typeof e.status === "number" ? e.status : 0, e.code || "error", e.message || "the call failed", e.hint || "", e.fields ?? {});
    this.name = "ConnectError";
    this.body = e.body;
    this.ms = typeof e.ms === "number" ? e.ms : 0;
  }
  toJSON() {
    return { status: this.status, code: this.code, message: this.message, hint: this.hint, ...(Object.keys(this.fields).length ? { fields: { ...this.fields } } : {}) };
  }
}

/** No advice of the server's own: a read may go again; a write may have landed, so look first. */
const RETRY = "Try again in a moment.";
const LOOK = "It may have gone through. Check before you try again.";
/** A message for an answer with none of its own: never "HTTP 502". */
const said = (status: number) =>
  status >= 500 ? "Something went wrong on the server" : status === 404 ? "It wasn't found" : status === 401 ? "Your sign-in expired" : status === 403 ? "Your account can't do this" : "The request didn't go through";

/** Anything thrown, as a ConnectError (the app's ApiError and plain `{code, message}` objects keep their fields). */
export function asConnectError(e: unknown): ConnectError {
  if (e instanceof ConnectError) return e;
  if (e instanceof ApiError) return new ConnectError({ status: e.status, code: e.code, message: e.message, hint: e.hint, fields: { ...e.fields } });
  if (e && typeof e === "object" && "code" in e && "message" in e) return new ConnectError(e as ErrorInit);
  return new ConnectError({ code: "error", message: e instanceof Error ? e.message : String(e), hint: RETRY });
}

/** `e` told in the module's own words, for a form to show: same status, code and `error.fields`, no hint of its own. */
export function withWords(e: unknown, words: string): ConnectError {
  const x = asConnectError(e);
  return new ConnectError({ status: x.status, code: x.code, message: words, hint: "", body: x.body, ms: x.ms, fields: { ...x.fields } });
}

const CODES: Record<number, string> = { 400: "bad_request", 401: "unauthorized", 403: "forbidden", 404: "not_found", 409: "conflict", 422: "unprocessable", 429: "rate_limited" };
const HINTS: Record<number, string> = {
  401: "Your sign-in expired. Reload the page to sign in again.",
  403: "Your account can't do this. Ask an admin for access.",
  404: "It wasn't found. Check the link, then try again.",
  409: "It clashes with what's already saved. Reload, then try again.",
  422: "Some details weren't accepted. Check them, then try again.",
  429: "Too many tries at once. Wait a moment, then try again.",
};
const codeFor = (status: number) => CODES[status] ?? (status >= 500 ? "server_error" : "http_error");
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

function fieldsOf(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [name, message] of Object.entries(v as Record<string, unknown>)) if (typeof message === "string" && message.trim()) out[name] = message.trim();
  return Object.keys(out).length ? out : undefined;
}

/** The server's `{error: {code, message, hint}}` (or a bare `{code, message, hint}`) from a failed answer. */
export function failure(status: number, body: unknown, ms: number, method: Method = "GET"): ConnectError {
  const o = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const e = (o.error && typeof o.error === "object" ? o.error : o) as Record<string, unknown>;
  const message = str(e.message) ?? str(o.error) ?? (typeof body === "string" ? str(body.slice(0, 300)) : undefined);
  return new ConnectError({ status, code: str(e.code) ?? codeFor(status), message: message ?? said(status), hint: str(e.hint) ?? HINTS[status] ?? (method === "GET" ? RETRY : LOOK), body, ms, fields: fieldsOf(e.fields) });
}

const TIMEOUT_MS = 20_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** One call to `path` (under /api/). Resolves with the 2xx answer; rejects with a ConnectError. */
export async function request(_service: Service, method: Method, path: string, body?: unknown): Promise<Reply> {
  if (!path.startsWith("/api/") || path.includes("#") || (path.split("?")[0] ?? "").split("/").some((s) => s === "." || s === ".."))
    throw new ConnectError({ code: "bad_request", message: "That address isn't one the server can open", body: path });
  const t0 = Date.now();
  const headers: Record<string, string> = body === undefined ? { Accept: "application/json" } : { Accept: "application/json", "Content-Type": "application/json" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ConnectError({ code: "timeout", message: "The server didn't answer in time", hint: method === "GET" ? RETRY : LOOK, ms: Date.now() - t0 })), TIMEOUT_MS);
  });
  let raw;
  try {
    raw = await Promise.race([activeTransport().request(method, path, headers, body === undefined ? undefined : encoder.encode(JSON.stringify(body))), late]);
  } catch (e) {
    if (e instanceof ConnectError) throw e;
    throw new ConnectError({ code: "network", message: "Can't reach the server", hint: "Check your connection, then try again.", body: e instanceof Error ? e.message : String(e), ms: Date.now() - t0 });
  } finally {
    clearTimeout(timer);
  }
  const text = decoder.decode(raw.body);
  let parsed: unknown = text;
  if (text && /json/i.test(raw.contentType)) {
    try {
      parsed = JSON.parse(text);
    } catch {
      // Not JSON after all: keep the text.
    }
  }
  const ms = Date.now() - t0;
  if (raw.status < 200 || raw.status >= 300) throw failure(raw.status, parsed, ms, method);
  return { status: raw.status, body: parsed, contentType: raw.contentType, ms };
}
