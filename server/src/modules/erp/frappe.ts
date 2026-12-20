// A small client for `ERPNext`'s REST API, which maps its errors onto the server's.

import { z } from "zod";

import {
  fromStr,
  HttpClient,
  type HttpInit,
  OmzError,
  jsonText,
  logger,
  parseJson,
  sortKeys,
} from "../../core/index.ts";
import { requestSignal } from "./cancel.ts";
import { ErpError, type Json, type JsonMap, extendPath, get } from "./model.ts";
import { fieldName } from "./writes.ts";

export type { Json, JsonMap } from "./model.ts";

const log = logger("omz_erp::frappe");

const TIMEOUT_MS = 120_000;

const INSPECT = Symbol.for("nodejs.util.inspect.custom");

/** Each `Frappe` owns its client, as the Rust struct did; its pooled connections close when it goes, as on drop. */
const DROPPED = new FinalizationRegistry<HttpClient>((http) => http.close());

function core(error: OmzError): ErpError {
  return new ErpError({ kind: "Core", error });
}

/** Why `base` is no URL, as the server's URL parser says it. */
function parseProblem(base: string): string {
  return /^[A-Za-z][A-Za-z0-9+.-]*:/.test(base) ? "invalid URL" : "relative URL without a base";
}

/** Who a request runs as: a person's own key, or the OMZ service account. */
export class Frappe {
  readonly base: URL;
  /** `Client::builder().timeout(TIMEOUT)`: reqwest's defaults otherwise (no User-Agent, 10 redirects). */
  readonly #http: HttpClient;
  readonly #token: string;

  /** A client for `base` (such as `http://127.0.0.1:8580`) that signs with `key` (`api_key:api_secret`). */
  constructor(base: string, key: string) {
    let parsed: URL;
    try {
      parsed = new URL(base);
    } catch {
      throw core(
        OmzError.domain(
          500,
          "internal_error",
          `invalid ERP address ${base}: ${parseProblem(base)}`,
          "Check the erp.url setting.",
        ),
      );
    }
    this.#http = new HttpClient({ timeoutMs: TIMEOUT_MS });
    DROPPED.register(this, this.#http);
    this.base = parsed;
    this.#token = `token ${key}`;
  }

  toString(): string {
    return `Frappe { base: ${JSON.stringify(this.base.href)}, .. }`;
  }

  [INSPECT](): string {
    return this.toString();
  }

  toJSON(): { base: string } {
    return { base: this.base.href };
  }

  /** The base address with `segments` appended, each one percent-encoded. */
  url(segments: string[]): string {
    const url = extendPath(this.base, segments);
    if (url === null) {
      throw unavailable("the ERP address cannot take a path");
    }
    return url.href;
  }

  private async send(method: string, url: string, body?: Json): Promise<Json> {
    const headers: Record<string, string> = {
      Authorization: this.#token,
      Accept: "application/json",
    };
    // The client's timeout bounds the call and its answer's body; the request going away stops both.
    const signal = requestSignal();
    const init: HttpInit = signal === undefined ? { method, headers } : { method, headers, signal };
    if (body !== undefined) {
      // `RequestBuilder::json`: the bytes `serde_json::to_vec` writes, and its Content-Type.
      headers["Content-Type"] = "application/json";
      init.body = jsonText(sortKeys(body));
    }
    let response: Response;
    try {
      response = await this.#http.fetch(url, init);
    } catch (source) {
      // A request whose client went away stops quietly, as a dropped future did.
      if (requestSignal()?.aborted !== true) {
        log.warn("cannot reach the ERP", { error: source instanceof Error ? source.message : String(source) });
      }
      throw unavailable("the ERP does not answer");
    }
    return answer(response);
  }

  /** `POST /api/method/<method>` with `args` as JSON; `ERPNext`'s `message`. */
  async call(method: string, args: Json): Promise<Json> {
    const url = this.url(["api", "method", method]);
    const body = await this.send("POST", url, args);
    return get(body, "message") ?? null;
  }

  async get(doctype: string, name: string): Promise<Json> {
    const url = this.url(["api", "resource", doctype, name]);
    return data(await this.send("GET", url));
  }

  async insert(doctype: string, doc: Json): Promise<Json> {
    const url = this.url(["api", "resource", doctype]);
    return data(await this.send("POST", url, doc));
  }

  async update(doctype: string, name: string, doc: Json): Promise<Json> {
    const url = this.url(["api", "resource", doctype, name]);
    return data(await this.send("PUT", url, doc));
  }

  /** Deletes a document; the books refuse one that other records link to with `409 erp_linked`. */
  async delete(doctype: string, name: string): Promise<void> {
    const url = this.url(["api", "resource", doctype, name]);
    await this.send("DELETE", url);
  }

  /** One page of `doctype` through `frappe.client.get_list`. */
  async list(query: ListCall): Promise<Json[]> {
    const found = await this.call("frappe.client.get_list", listCallArgs(query));
    return Array.isArray(found) ? found : [];
  }

  /** Cancels a submitted document, then reads it back. */
  async cancel(doctype: string, name: string): Promise<Json> {
    await this.call("frappe.client.cancel", { doctype, name });
    return this.get(doctype, name);
  }

  /** Submits a draft through the bridge, as the caller. */
  async submit(doctype: string, name: string): Promise<Json> {
    return this.call("omz_bridge.api.submit", { doctype, name });
  }
}

/** The arguments of `frappe.client.get_list`. */
export interface ListCall {
  doctype: string;
  fields: readonly string[];
  filters: Json[];
  orFilters: Json[];
  orderBy: string;
  /** A field to group by, for sums; none when empty. */
  groupBy: string;
  start: number | bigint;
  /** One more than the page, to tell whether another follows. */
  fetch: number;
}

/** The JSON `frappe.client.get_list` takes for `call`. */
export function listCallArgs(call: ListCall): JsonMap {
  const args: JsonMap = {
    doctype: call.doctype,
    fields: call.fields,
    filters: call.filters,
    order_by: call.orderBy,
    limit_start: call.start,
    limit_page_length: call.fetch,
  };
  if (call.orFilters.length > 0) {
    args["or_filters"] = call.orFilters;
  }
  if (call.groupBy !== "") {
    args["group_by"] = call.groupBy;
  }
  return args;
}

function data(body: Json): Json {
  return get(body, "data") ?? null;
}

async function answer(response: Response): Promise<Json> {
  const status = response.status;
  let text = "";
  try {
    text = await response.text();
  } catch {
    text = "";
  }
  let body: Json = null;
  try {
    body = parseJson(text) as Json;
  } catch {
    body = null;
  }
  if (status >= 200 && status < 300) {
    return body;
  }
  throw failure(status, body);
}

/** The server error for an `ERPNext` failure with `status` and JSON `body`. */
export function failure(status: number, body: Json): ErpError {
  const text = message(body);
  const excType = get(body, "exc_type");
  const kind = typeof excType === "string" ? excType : "";
  switch (kind) {
    case "MandatoryError":
      return invalid(text, mandatoryFields(body));
    case "TimestampMismatchError":
      return core(
        OmzError.conflict("erp_conflict", or(text, "someone changed the document meanwhile; read it again")),
      );
    case "LinkExistsError":
      return core(OmzError.conflict("erp_linked", or(text, "other records link to it")));
    case "DuplicateEntryError":
    case "UniqueValidationError":
      return core(OmzError.conflict("already_exists", or(text, "a record with that name exists")));
    default:
      break;
  }
  let error: OmzError;
  switch (status) {
    case 401:
      error = OmzError.domain(
        403,
        "erp_key_refused",
        "the ERP refused the key",
        "Retry; the key is issued again. If it persists an admin checks erp.admin_status.",
      );
      break;
    case 403:
      error = OmzError.domain(
        403,
        "forbidden",
        or(text, "your ERP role does not allow this"),
        "Ask an admin for the ERP permission this needs (erp:write or erp:approve).",
      );
      break;
    case 404:
      error = OmzError.notFound("ERP record");
      break;
    case 409:
      error = OmzError.conflict("erp_conflict", or(text, "the record changed meanwhile"));
      break;
    case 400:
    case 417:
    case 422:
      return invalid(or(text, "the ERP rejected the request"), {});
    default:
      error = upstream(or(text, "the ERP failed"));
  }
  return core(error);
}

/** A 502 for a failure of the ERP itself. */
export function upstream(text: string): OmzError {
  return OmzError.domain(502, "upstream_error", text, "Retry. If it keeps failing, an admin reads erp.admin_logs.");
}

function byteOrder(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

/** `entries` as a map ordered by key, a later entry replacing an earlier one with the same key. */
function sortedRecord(entries: Array<[string, string]>): Record<string, string> {
  const map = new Map<string, string>();
  for (const [key, value] of entries) {
    map.set(key, value);
  }
  const out: Record<string, string> = {};
  for (const key of [...map.keys()].toSorted(byteOrder)) {
    out[key] = map.get(key) ?? "";
  }
  return out;
}

function invalid(text: string, fields: Record<string, string>): ErpError {
  const named = sortedRecord(Object.entries(fields).map(([field, why]) => [fieldName(field), why]));
  return new ErpError({ kind: "Invalid", code: "erp_invalid", message: text, fields: named });
}

function or(text: string, fallback: string): string {
  return text === "" ? fallback : text;
}

/** `serde_json::from_str::<Value>(raw).ok()`. */
function parse(raw: string): unknown {
  try {
    return parseJson(raw);
  } catch {
    return undefined;
  }
}

/** `serde_json::from_str::<Vec<String>>(raw).ok()`. */
function serverMessages(raw: string): string[] | undefined {
  try {
    return fromStr(StringsSchema, raw);
  } catch {
    return undefined;
  }
}

const StringsSchema = z.array(z.string());

/**
 * The people-facing message of an `ERPNext` error: its first server message that is not a notice,
 * else the exception text.
 * A notice has a colour other than red, such as the orange "has no roles" beside an unrelated failure.
 */
export function message(body: Json): string {
  const raw = get(body, "_server_messages");
  let server: string[] = [];
  if (typeof raw === "string") {
    server = serverMessages(raw) ?? [];
  }
  let first: string | null = null;
  for (const entry of server) {
    const parsed = parse(entry);
    if (parsed === undefined) {
      continue;
    }
    const indicator = get(parsed, "indicator");
    if (typeof indicator === "string" && indicator !== "red") {
      continue;
    }
    const text = get(parsed, "message");
    if (typeof text === "string") {
      first = stripTags(text);
      break;
    }
  }
  if (first !== null && first !== "") {
    return first;
  }
  const exceptionValue = get(body, "exception");
  const exception = typeof exceptionValue === "string" ? exceptionValue : "";
  const at = exception.indexOf(": ");
  const text = at === -1 ? exception : exception.slice(at + 2);
  return stripTags(text);
}

/** `[Purchase Order, new-1]: schedule_date, supplier` as `{schedule_date: required, supplier: required}`. */
function mandatoryFields(body: Json): Record<string, string> {
  const exceptionValue = get(body, "exception");
  const exception = typeof exceptionValue === "string" ? exceptionValue : "";
  const at = exception.lastIndexOf("]: ");
  if (at === -1) {
    return {};
  }
  const list = exception.slice(at + 3);
  const entries: Array<[string, string]> = list
    .split(",")
    .map((field) => field.trim())
    .filter((f) => f !== "" && /^[A-Za-z0-9_]+$/.test(f))
    .map((f) => [f, "is required"]);
  return sortedRecord(entries);
}

export function stripTags(text: string): string {
  let out = "";
  let inside = false;
  for (const c of text) {
    if (c === "<") {
      inside = true;
    } else if (c === ">" && inside) {
      inside = false;
    } else if (!inside) {
      out += c;
    }
  }
  // `split_whitespace().join(" ")`; `\s` is the same set `trim` strips.
  return out.trim().split(/\s+/).join(" ");
}

export function unavailable(text: string): ErpError {
  return core(
    OmzError.domain(503, "not_ready", text, "The ERP is starting or stopped; an admin checks erp.admin_status."),
  );
}
