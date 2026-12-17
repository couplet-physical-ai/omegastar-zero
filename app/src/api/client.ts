import { sseParser } from "./sse";
import { type RawResponse, type Transport, webTransport } from "./transport";

/** A failed request, carrying the server's `{"error": {code, message, hint}}` body. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly hint: string;
  /** Body field name to message, for validation errors that name fields (`error.fields`). */
  readonly fields: Readonly<Record<string, string>>;

  constructor(status: number, code: string, message: string, hint = "", fields: Record<string, string> = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.hint = hint;
    this.fields = fields;
  }
}

export type Query = Record<string, string | number | boolean | null | undefined>;

let transport: Transport = webTransport;
let setupToken: string | null = null;

/** Swaps how requests travel (the Tauri build installs its pinned transport at start). */
export function useTransport(next: Transport): void {
  transport = next;
}
export const activeTransport = (): Transport => transport;

/** What requests tell about the server: the version it answered as, and that it stopped answering. */
export interface ServerSignals {
  version: (version: string) => void;
  trouble: () => void;
}

let signals: ServerSignals = { version: () => undefined, trouble: () => undefined };

/** Where requests report the server's version and its restarts (../shell/serverVersion.ts listens). */
export function listenToServer(next: ServerSignals): void {
  signals = next;
}

/** Answers a proxy gives while the server behind it restarts. */
const RESTARTING = new Set([502, 503, 504]);

/** Sends `Authorization: Setup <token>` on setup requests while setup is incomplete. */
export function setSetupToken(token: string | null): void {
  setupToken = token;
}

export function withQuery(path: string, query?: Query): string {
  if (!query) return path;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null) params.append(key, String(value));
  }
  const text = params.toString();
  if (!text) return path;
  return `${path}${path.includes("?") ? "&" : "?"}${text}`;
}

function authHeaders(path: string): Record<string, string> {
  return setupToken && path.startsWith("/api/setup") ? { Authorization: `Setup ${setupToken}` } : {};
}

const decoder = new TextDecoder();

export function parseResponse<T>(response: RawResponse): T {
  const text = decoder.decode(response.body);
  const isJson = response.contentType.includes("json");
  let data: unknown = text;
  if (isJson && text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (response.status >= 200 && response.status < 300) {
    return (text ? data : undefined) as T;
  }
  const error = (data as { error?: { code?: string; message?: string; hint?: string; fields?: unknown } } | null)?.error;
  if (error && typeof error === "object") {
    return throwError(response.status, error.code, error.message, error.hint, fieldErrors(error.fields));
  }
  return throwError(response.status, undefined, text || undefined, undefined);
}

function fieldErrors(fields: unknown): Record<string, string> {
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) return {};
  return Object.fromEntries(Object.entries(fields).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

function throwError(status: number, code?: string, message?: string, hint?: string, fields?: Record<string, string>): never {
  throw new ApiError(status, code ?? `http_${status}`, message ?? `Request failed (${status})`, hint ?? "", fields);
}

async function send<T>(
  method: string,
  path: string,
  body?: Uint8Array,
  contentType?: string,
): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json", ...authHeaders(path) };
  if (contentType) headers["Content-Type"] = contentType;
  let response: RawResponse;
  try {
    response = await transport.request(method, path, headers, body);
  } catch (error) {
    signals.trouble();
    throw new ApiError(0, "network_error", error instanceof Error ? error.message : String(error), "Check that the server is reachable.");
  }
  if (response.version) signals.version(response.version);
  if (RESTARTING.has(response.status)) signals.trouble();
  return parseResponse<T>(response);
}

const encoder = new TextEncoder();

function json<T>(method: string, path: string, body?: unknown): Promise<T> {
  if (body === undefined) return send<T>(method, path);
  return send<T>(method, path, encoder.encode(JSON.stringify(body)), "application/json");
}

const RETRY_MS = 2000;

export const api = {
  get: <T>(path: string, query?: Query) => send<T>("GET", withQuery(path, query)),
  post: <T>(path: string, body?: unknown) => json<T>("POST", path, body),
  put: <T>(path: string, body?: unknown) => json<T>("PUT", path, body),
  patch: <T>(path: string, body?: unknown) => json<T>("PATCH", path, body),
  del: <T>(path: string) => send<T>("DELETE", path),
  async upload<T>(path: string, file: Blob, field = "file"): Promise<T> {
    const form = new FormData();
    form.append(field, file);
    const encoded = new Response(form);
    const contentType = encoded.headers.get("content-type") ?? "multipart/form-data";
    return send<T>("POST", path, new Uint8Array(await encoded.arrayBuffer()), contentType);
  },
  /** Follows a server-sent event stream, reconnecting after a drop, until the returned function runs. */
  events(path: string, onData: (data: unknown) => void): () => void {
    let stop: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let closed = false;
    const open = () => {
      const feed = sseParser((data) => {
        try {
          onData(JSON.parse(data));
        } catch {
          onData(data);
        }
      });
      stop = transport.stream(path, authHeaders(path), feed, () => {
        if (closed) return;
        signals.trouble();
        timer = setTimeout(open, RETRY_MS);
      });
    };
    open();
    return () => {
      closed = true;
      if (timer) clearTimeout(timer);
      stop?.();
    };
  },
  url: (path: string) => transport.url(path),
  /** A URL for `<img src>` and downloads that carries the session: `url()` on the web, an object URL in Tauri. */
  blobUrl: (path: string): Promise<string> => (transport.blobUrl ? transport.blobUrl(path) : Promise.resolve(transport.url(path))),
  /** Whether `blobUrl()` must fetch, so `url()` cannot be used directly. */
  needsBlobUrl: (): boolean => transport.blobUrl !== undefined,
};
