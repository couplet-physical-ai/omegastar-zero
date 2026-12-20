// Calls to the signing engine's API v2 (`/api/v2`) with one person's token, so the engine acts as them.

import {
  type HttpClient,
  jsonText,
  MultipartForm,
  MultipartPart,
  OmzError,
  parseJson,
  readValue,
  sortKeys,
} from "../../core/index.ts";

const TIMEOUT_MS = 60_000;
/** How often a call refused at connect is tried in all, and the pause between tries. */
const REFUSED_TRIES = 4;
const REFUSED_PAUSE_MS = 500;

/** Query pairs, as reqwest's `.query(&[(&str, String)])` takes them. */
export type Query = ReadonlyArray<readonly [string, string]>;

/** Takes at most `count` Unicode scalar values of `text`, as `chars().take(count)` does. */
function takeChars(text: string, count: number): string {
  return Array.from(text).slice(0, count).join("");
}

/** `Value::to_string()` of a body built with `json!`: compact, object keys sorted, `f64` in serde's form. */
function valueText(value: unknown): string {
  return jsonText(sortKeys(value));
}

/** What the engine answered when it refused a call. */
export function refused(status: number, body: string): OmzError {
  let message: string | null = null;
  try {
    const value: unknown = parseJson(body);
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const field = (value as Record<string, unknown>)["message"];
      if (typeof field === "string") message = field;
    }
  } catch {
    message = null;
  }
  const words = message ?? takeChars(body, 300);
  switch (status) {
    case 404:
      return OmzError.notFound("document");
    case 400:
    case 422:
      return OmzError.domain(
        422,
        "sign_invalid",
        `the signing engine refused it: ${words}`,
        "Check the values and try again.",
      );
    case 409:
      return OmzError.conflict("sign_conflict", `the signing engine refused it: ${words}`);
    default:
      return OmzError.domain(
        502,
        "sign_engine",
        `the signing engine answered ${status}: ${words}`,
        "services.logs sign shows what the engine wrote.",
      );
  }
}

/** True when `error`, or an error it wraps, is a refused TCP connection: nothing reached the engine. */
export function refusedConnection(error: unknown): boolean {
  for (let seen: unknown = error, depth = 0; seen !== null && typeof seen === "object" && depth < 4; depth += 1) {
    const code = (seen as { code?: unknown }).code;
    if (code === "ECONNREFUSED" || code === "ConnectionRefused") return true;
    seen = (seen as { cause?: unknown }).cause;
  }
  return false;
}

function unreachableEngine(text: string): OmzError {
  return OmzError.domain(
    502,
    "sign_engine",
    `the signing engine does not answer: ${text}`,
    "sign.admin_status shows whether it runs; services.logs sign what it wrote.",
  );
}

/** The engine's API, as one person. */
export class Documenso {
  readonly #http: HttpClient;
  /** `http://<address>`, without the `/api/v2`. */
  readonly base: string;
  readonly #token: string;
  /** Aborted when the request a handler serves goes away, as axum dropped the handler's future and its calls. */
  readonly #signal: AbortSignal | null;

  constructor(http: HttpClient, base: string, token: string, signal: AbortSignal | null = null) {
    this.#http = http;
    this.base = base.replace(/\/+$/u, "");
    this.#token = token;
    this.#signal = signal;
  }

  /** `Documenso { base: "…", .. }`, never the token. */
  toString(): string {
    return `Documenso { base: ${JSON.stringify(this.base)}, .. }`;
  }

  toJSON(): { base: string } {
    return { base: this.base };
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return this.toString();
  }

  #url(path: string, query: Query): string {
    let url = `${this.base}/api/v2${path}`;
    if (query.length > 0) {
      const params = new URLSearchParams();
      for (const [key, value] of query) params.append(key, value);
      url += `${url.includes("?") ? "&" : "?"}${params.toString()}`;
    }
    return url;
  }

  async #send(
    method: string,
    path: string,
    query: Query,
    body: string | MultipartForm | null,
  ): Promise<Response> {
    const headers: [string, string][] = [["authorization", `Bearer ${this.#token}`]];
    // A string is a `RequestBuilder::json` body: its Content-Type follows the request's headers. A multipart
    // form adds its own Content-Type and Content-Length, as `RequestBuilder::multipart` does.
    if (typeof body === "string") headers.push(["content-type", "application/json"]);
    const url = this.#url(path, query);
    let response: Response | undefined;
    for (let attempt = 1; response === undefined; attempt += 1) {
      try {
        // reqwest's `.timeout(TIMEOUT)` sets one deadline for the call and response body, then aborts both.
        // A disconnect also aborts the call and body read.
        response = await this.#http.fetch(url, {
          method,
          headers,
          body,
          timeoutMs: TIMEOUT_MS,
          ...(this.#signal === null ? {} : { signal: this.#signal }),
        });
      } catch (error) {
        // While a new engine pod takes over, the old one may refuse a connection for a moment before K3s stops
        // sending to it. A refused connection carried nothing, so it is safe to ask again.
        if (attempt < REFUSED_TRIES && refusedConnection(error) && this.#signal?.aborted !== true) {
          await Bun.sleep(REFUSED_PAUSE_MS);
          continue;
        }
        throw unreachableEngine(error instanceof Error ? error.message : String(error));
      }
    }
    if (response.ok) return response;
    let text = "";
    try {
      // `Response::text` without the charset feature: `String::from_utf8_lossy`, a leading BOM kept.
      text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await response.arrayBuffer());
    } catch {
      text = "";
    }
    throw refused(response.status, text);
  }

  /**
   * `serde_json::from_slice::<Value>` reads each answer from its bytes as serde did.
   * It sorts keys, keeps floats as `f64` and preserves exact big integers.
   * It uses serde's error text for a body that is not JSON.
   */
  async #json<T>(response: Response): Promise<T> {
    let bytes: ArrayBuffer;
    try {
      bytes = await response.arrayBuffer();
    } catch (error) {
      throw unreachableEngine(error instanceof Error ? error.message : String(error));
    }
    try {
      return readValue(new Uint8Array(bytes)) as T;
    } catch (error) {
      throw OmzError.json(error);
    }
  }

  /** `GET <path>` with `query`. */
  async get<T>(path: string, query: Query): Promise<T> {
    return this.#json<T>(await this.#send("GET", path, query, null));
  }

  /** `POST <path>` with a JSON body. */
  async post<T>(path: string, body: unknown): Promise<T> {
    const response = await this.#send("POST", path, [], valueText(body));
    return this.#json<T>(response);
  }

  /** `POST <path>` with a JSON body, when only success matters. */
  async call(path: string, body: unknown): Promise<void> {
    await this.#send("POST", path, [], valueText(body));
  }

  /** `POST <path>` with the multipart form the engine's create calls take: `payload` JSON and `file`. */
  async upload<T>(path: string, payload: unknown, fileName: string, pdf: Uint8Array): Promise<T> {
    const file = MultipartPart.bytes(pdf).fileName(fileName).mimeStr("application/pdf");
    const json = MultipartPart.text(valueText(payload)).mimeStr("application/json");
    const form = new MultipartForm().part("payload", json).part("file", file);
    const response = await this.#send("POST", path, [], form);
    return this.#json<T>(response);
  }

  /** The bytes `GET <path>` answers, such as a PDF. */
  async bytes(path: string, query: Query): Promise<Uint8Array> {
    const response = await this.#send("GET", path, query, null);
    try {
      return new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      throw unreachableEngine(error instanceof Error ? error.message : String(error));
    }
  }
}
