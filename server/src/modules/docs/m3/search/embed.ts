/**
 * Page embeddings for meaning-based re-ranking. They need both pgvector (migration 8020) and an embeddings
 * endpoint in the `docs.embeddings` setting; without either, search ranks words and trigrams only.
 * Embeddings are derived data like the content columns: no audit row, and a newer `content_rev` is never
 * overwritten.
 */
import { createHash } from "node:crypto";

import { z } from "zod";

import {
  type AppState,
  deserializeJson,
  type Executor,
  f32,
  fromValue,
  HttpClient,
  jsonText,
  logger,
  SerdeError,
  serde,
  settings,
} from "../../../../core/index.ts";

import { hub, type Stopping } from "../../hub.ts";

const log = logger("omz_docs::m3::search::embed");

/** The setting naming the embeddings endpoint. */
export const SETTING = "docs.embeddings";
/** Components of every embedding (the column is `vector(1024)`). */
export const DIMS = 1024;
/** Body characters embedded after the title. */
export const EMBED_CHARS = 8000;
/** Most pages one pass embeds. */
export const MAX_BATCH = 500;
/** The bound on one endpoint call. */
export const CALL_TIMEOUT = 10_000; // ms
const EVERY = 30_000; // ms
const SETUP_EVERY = 600_000; // ms

/** `docs.embeddings`: an OpenAI-compatible `POST …/embeddings` endpoint. */
export interface Endpoint {
  /** The full URL, for example `http://127.0.0.1:11434/v1/embeddings` */
  url: string;
  model: string;
  /** Sent as a bearer token when set */
  api_key: string | null;
}

const ENDPOINT = serde(
  z.object({ url: z.string(), model: z.string(), api_key: z.string().nullish() }),
  { name: "Endpoint" },
);

export const Endpoint = {
  /** serde's `Deserialize` for [`Endpoint`]: `url` and `model` required strings, `api_key` optional. */
  fromJson(value: unknown): Endpoint {
    const v = fromValue(ENDPOINT, value);
    return { url: v.url, model: v.model, api_key: v.api_key ?? null };
  },
};

/** Text to a unit vector of [`DIMS`] components, or nothing. */
export type Embedder =
  | { kind: "Off" }
  | { kind: "Http"; endpoint: Endpoint }
  /** Tests: a deterministic vector per text, where shared words give nearby vectors */
  | { kind: "Fake" };

/** Why an endpoint gave no embedding. */
export class EmbedError extends Error {
  private constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "EmbedError";
  }

  static failed(cause: unknown): EmbedError {
    const text = cause instanceof Error ? cause.message : String(cause);
    return new EmbedError(`the embeddings endpoint failed: ${text}`, cause);
  }

  static dims(n: number): EmbedError {
    return new EmbedError(`the embeddings endpoint answered ${n} components, not 1024`);
  }

  static empty(): EmbedError {
    return new EmbedError("the embeddings endpoint answered no embedding");
  }
}

export const Embedder = {
  Off: { kind: "Off" } as Embedder,
  Fake: { kind: "Fake" } as Embedder,
  Http(endpoint: Endpoint): Embedder {
    return { kind: "Http", endpoint };
  },

  /** The embedder the `docs.embeddings` setting names; `Off` when unset or blank. */
  async configured(conn: Executor): Promise<Embedder> {
    const endpoint = await settings.get(conn, SETTING, Endpoint.fromJson);
    if (endpoint === undefined) return Embedder.Off;
    if (endpoint.url.trim() === "" || endpoint.model.trim() === "") return Embedder.Off;
    return Embedder.Http(endpoint);
  },

  /**
   * The embedding of `text`; `null` when off. Throws [`EmbedError`]; an aborted `signal` (the request's client went
   * away) stops the call and rethrows its reason.
   */
  async embed(embedder: Embedder, text: string, signal?: AbortSignal): Promise<number[] | null> {
    switch (embedder.kind) {
      case "Off":
        return null;
      case "Http":
        return call(embedder.endpoint, text, signal);
      case "Fake":
        return fake(text);
    }
  },
};

async function call(endpoint: Endpoint, text: string, signal?: AbortSignal): Promise<number[]> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const key = endpoint.api_key;
  if (key !== null && key !== "") headers["authorization"] = `Bearer ${key}`;
  let answer: Uint8Array;
  try {
    // `reqwest::Client::builder().timeout(CALL_TIMEOUT).build()`: core's client bounds the whole call, body
    // included. A request whose client went away stops the call too (axum drops the handler future, and the call
    // with it).
    const client = new HttpClient({ timeoutMs: CALL_TIMEOUT });
    const url = endpoint.url.trim();
    const response = await client.fetch(url, {
      method: "POST",
      headers,
      body: jsonText({
        model: endpoint.model.trim(),
        input: text,
        dimensions: DIMS,
        encoding_format: "float",
      }),
      ...(signal === undefined ? {} : { signal }),
    });
    // `error_for_status()`: a 4xx/5xx answer fails the call (the client's own error texts otherwise).
    if (response.status >= 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`HTTP ${response.status} from ${response.url}`);
    }
    // `json()`: the body bytes through the serde reader.
    answer = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    if (signal?.aborted === true) throw signal.reason;
    throw EmbedError.failed(error);
  }
  const first = readResponse(answer);
  if (first === null) throw EmbedError.empty();
  if (first.length !== DIMS) throw EmbedError.dims(first.length);
  return normalise(first);
}

/** serde's `Response { data: Vec<Datum> }` with `Datum { embedding: Vec<f32> }`. */
const RESPONSE = serde(
  z.object({ data: z.array(serde(z.object({ embedding: z.array(f32()) }), { name: "Datum" })) }),
  { name: "Response" },
);

/**
 * `json::<Response>()` over the body bytes: the first embedding, `null` when `data` is empty. A body serde refuses
 * fails the call with the serde reader's text.
 */
export function readResponse(body: Uint8Array | string): number[] | null {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  let answer: z.output<typeof RESPONSE>;
  try {
    answer = deserializeJson(bytes, RESPONSE, { paths: false });
  } catch (error) {
    if (error instanceof SerdeError) throw EmbedError.failed(error);
    throw error;
  }
  return answer.data[0]?.embedding.map((x) => Math.fround(x)) ?? null;
}

/** Where pgvector's type and operators live, quoted, once the embedding column exists. */
export async function schema(conn: Executor): Promise<string | null> {
  const rows = (await conn
    .unsafe(
      "SELECT quote_ident(omz.docs_vector_schema()), EXISTS (SELECT 1 FROM pg_attribute " +
        "WHERE attrelid = 'omz.docs_pages'::regclass AND attname = 'embedding' AND NOT attisdropped)",
    )
    .values()) as unknown as [string | null, boolean][];
  const [found, column] = rows[0] ?? [null, false];
  return column ? found : null;
}

/** The query's embedding and pgvector's schema, when both exist. An endpoint failure costs only the re-ranking. */
export async function forQuery(state: AppState, text: string, signal?: AbortSignal): Promise<Meaning | null> {
  const sql = state.db().sql;
  const where = await schema(sql);
  if (where === null) return null;
  const embedder = await Embedder.configured(sql);
  return withEmbedder(embedder, where, text, signal);
}

/** Rust `with`: the meaning of `text` through `embedder`, `null` when off or failing. */
export async function withEmbedder(
  embedder: Embedder,
  schemaName: string,
  text: string,
  signal?: AbortSignal,
): Promise<Meaning | null> {
  try {
    const vector = await Embedder.embed(embedder, text, signal);
    return vector === null ? null : new Meaning(schemaName, vector);
  } catch (error) {
    if (!(error instanceof EmbedError)) throw error;
    log.warn("docs: search runs without meaning re-ranking", { error: error.message });
    return null;
  }
}

/** A query embedding and the schema its operators are named through. */
export class Meaning {
  readonly schema: string;
  readonly vector: number[];

  constructor(schemaName: string, vector: number[]) {
    this.schema = schemaName;
    this.vector = vector;
  }

  /** The score term added to a candidate's rank: 0.3 times its cosine similarity, never below zero. */
  term(param: number): string {
    const s = this.schema;
    return ` + 0.3 * greatest(coalesce(1 - (p.embedding OPERATOR(${s}.<=>) $${param}::float4[]::${s}.vector), 0), 0)`;
  }
}

/** Embeds up to `batch` stale pages with `embedder`; returns how many were stored (0 when off or without pgvector). */
export async function embedPending(state: AppState, embedder: Embedder, batch: number): Promise<number> {
  const sql = state.db().sql;
  const found = await schema(sql);
  if (found === null) return 0;
  const rows = (await sql
    .unsafe(
      "SELECT id, content_rev, title, left(content_text, $2) FROM omz.docs_pages " +
        "WHERE deleted_at IS NULL AND embedded_rev < content_rev ORDER BY edited_at, id LIMIT $1",
      [Math.min(Math.max(batch, 1), MAX_BATCH), EMBED_CHARS],
    )
    .values()) as unknown as [string, number, string, string][];
  const store =
    `UPDATE omz.docs_pages SET embedding = $3::float4[]::${found}.vector, embedded_rev = $2 ` +
    "WHERE id = $1 AND content_rev = $2";
  let stored = 0;
  for (const [id, rev, title, body] of rows) {
    let vector: number[] | null;
    try {
      vector = await Embedder.embed(embedder, `${title}\n${body}`);
    } catch (error) {
      if (!(error instanceof EmbedError)) throw error;
      log.warn("docs: page embeddings paused", { error: error.message });
      return stored;
    }
    if (vector === null) return stored;
    const done = await sql.unsafe(store, [id, rev, vector] as never[]);
    stored += done.count > 0 ? 1 : 0;
  }
  return stored;
}

/**
 * Every 30 s, embeds stale pages while an endpoint is configured. Every 10 minutes it also retries
 * `omz.docs_vector_setup()`, so pgvector installed after the migration is used without a restart.
 */
export function run(state: AppState): void {
  hub(state).spawn(async (stopping: Stopping) => {
    const setupAt: { at: number | null } = { at: null };
    const stopped = stopping.wait().then(() => true);
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const tick = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), EVERY);
      });
      const stop = await Promise.race([stopped, tick]);
      clearTimeout(timer);
      if (stop) return;
      try {
        await pass(state, setupAt);
      } catch (error) {
        log.warn("docs: page embedding pass failed", { error: errorText(error) });
      }
    }
  });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function pass(state: AppState, setupAt: { at: number | null }): Promise<void> {
  const sql = state.db().sql;
  const embedder = await Embedder.configured(sql);
  if (embedder.kind === "Off") return;
  if (setupAt.at === null || performance.now() - setupAt.at >= SETUP_EVERY) {
    setupAt.at = performance.now();
    await sql.unsafe("SELECT omz.docs_vector_setup()");
  }
  const stored = await embedPending(state, embedder, MAX_BATCH);
  if (stored > 0) log.debug("docs: pages embedded", { stored });
}

/**
 * Sum of one SHA-256-seeded pseudo-random vector per lowercase word, normalised: shared words give nearby vectors.
 * (Tests only in Rust.)
 */
export function fake(text: string): number[] {
  const lower = text.toLowerCase();
  const words = lower.split(/[^\p{Alphabetic}\p{N}]/u).filter((w) => w !== "");
  if (words.length === 0) words.push(lower);
  const sum: number[] = Array.from({ length: DIMS }, () => 0);
  for (const word of words) {
    const seed = createHash("sha256").update(word, "utf8").digest();
    let i = 0;
    for (let block = 0; block < 64; block += 1) {
      const le = Buffer.alloc(4);
      le.writeUInt32LE(block);
      const digest = createHash("sha256").update(seed).update(le).digest();
      for (let at = 0; at + 1 < digest.length && i < DIMS; at += 2) {
        const w = digest.readUInt16LE(at) / 32768 - 1;
        sum[i] = Math.fround((sum[i] ?? 0) + w);
        i += 1;
      }
    }
  }
  return normalise(sum);
}

/** Scales `v` to unit length in `f32` arithmetic; a zero vector stays as it is. */
export function normalise(v: number[]): number[] {
  let norm = 0;
  for (const x of v) norm = Math.fround(norm + Math.fround(x * x));
  norm = Math.fround(Math.sqrt(norm));
  if (norm === 0) return v;
  return v.map((x) => Math.fround(x / norm));
}
