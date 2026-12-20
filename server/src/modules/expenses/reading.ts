/**
 * Receipt reading with Claude: one forced tool call turns a receipt (PDF or photo) into the expense fields.
 * The API key is sealed at rest (AES-256-GCM, the module's own key) and is never logged, audited or returned.
 */

import { createCipheriv, createDecipheriv, createHash, getRandomValues } from "node:crypto";

import type Anthropic from "@anthropic-ai/sdk";
import { fileTypeFromBuffer } from "file-type";
import type { Hono } from "hono";
import { z } from "zod";

import {
  type AppState,
  type OmzEnv,
  type OpenApiRegistry,
  actorOf,
  audit,
  decodeBase64,
  jsonBody,
  jsonParam,
  jsonValue,
  logger,
  settings,
} from "../../core/index.ts";

const log = logger("omz_expenses::reading");

export interface ReadResult {
  fields: { spent_on?: string; merchant?: string; amount?: string; currency?: string; category?: string; purpose?: string };
  filled: string[];
  error: null | { code: "reading_off" | "reading_failed" | "reading_unsupported"; message: string };
}

const ADMIN = "expenses:admin";
const READING_SETTING = "expenses.reading";
const KEY_SETTING = "expenses.encryption_key";
/** Used when the models API cannot be listed. */
export const FALLBACK_MODEL = "claude-haiku-4-5";
const TIMEOUT_MS = 60_000;
const NONCE_LENGTH = 12;
const TAG_LENGTH = 16;

interface Stored {
  model: string | null;
  base_url: string | null;
  api_key_sealed: string | null;
}

const StoredSchema = z.object({
  model: z.string().nullish(),
  base_url: z.string().nullish(),
  api_key_sealed: z.string().nullish(),
});

// Sealing.

type Pool = ReturnType<AppState["db"]>["sql"];

async function moduleKey(pool: Pool): Promise<Uint8Array> {
  const existing = await settings.get(pool, KEY_SETTING, (v) => z.string().parse(v));
  if (existing === undefined) {
    const fresh = Buffer.from(getRandomValues(new Uint8Array(32))).toString("base64");
    await pool.unsafe("INSERT INTO omz.settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING", [
      KEY_SETTING,
      jsonParam(pool, fresh),
    ]);
  }
  const text = await settings.get(pool, KEY_SETTING, (v) => z.string().parse(v));
  const key = text === undefined ? null : decodeBase64(text);
  if (key === null || key.length !== 32) throw new Error("expenses key unusable");
  return key;
}

async function sealKey(pool: Pool, plain: string): Promise<string> {
  const key = await moduleKey(pool);
  const nonce = getRandomValues(new Uint8Array(NONCE_LENGTH));
  const c = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_LENGTH });
  const body = Buffer.concat([c.update(Buffer.from(plain, "utf8")), c.final()]);
  return Buffer.concat([nonce, body, c.getAuthTag()]).toString("base64");
}

async function openKey(pool: Pool, sealed: string): Promise<string> {
  const key = await moduleKey(pool);
  const bytes = Buffer.from(sealed, "base64");
  if (bytes.length < NONCE_LENGTH + TAG_LENGTH) throw new Error("sealed value too short");
  const d = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, NONCE_LENGTH), { authTagLength: TAG_LENGTH });
  d.setAuthTag(bytes.subarray(bytes.length - TAG_LENGTH));
  return Buffer.concat([d.update(bytes.subarray(NONCE_LENGTH, bytes.length - TAG_LENGTH)), d.final()]).toString("utf8");
}

async function load(pool: Pool): Promise<Stored> {
  const v = await settings.get(pool, READING_SETTING, (x) => StoredSchema.parse(x));
  return { model: v?.model ?? null, base_url: v?.base_url ?? null, api_key_sealed: v?.api_key_sealed ?? null };
}

// Models.

/** The Anthropic SDK once something used it. Loading it takes ~60 ms, so a server start does not load it. */
let sdk: typeof import("@anthropic-ai/sdk") | undefined;

async function client(apiKey: string, baseURL: string | null): Promise<Anthropic> {
  sdk ??= await import("@anthropic-ai/sdk");
  return new sdk.default({ apiKey, baseURL: baseURL ?? undefined, timeout: TIMEOUT_MS });
}

interface ModelInfo {
  id: string;
  at: number;
}

/** Lists the models once: every id (up to 1000) with its creation time. */
async function listModels(c: Anthropic): Promise<ModelInfo[]> {
  const found: ModelInfo[] = [];
  for await (const m of c.models.list({ limit: 1000 })) {
    found.push({ id: m.id, at: Date.parse(m.created_at) || 0 });
    if (found.length >= 1000) break;
  }
  return found;
}

/** Model ids containing `haiku`, newest first. */
function haikuOf(models: ModelInfo[]): string[] {
  return models
    .filter((m) => m.id.toLowerCase().includes("haiku"))
    .slice(0, 501)
    .toSorted((a, b) => b.at - a.at)
    .map((m) => m.id);
}

async function haikuModels(c: Anthropic): Promise<string[]> {
  return haikuOf(await listModels(c));
}

const MODELS_TTL_MS = 10 * 60 * 1000;
/** The last model list per base URL and key, so the settings screen does not ask Anthropic every time. The key is held only as a hash. */
const modelCache = new Map<string, { at: number; models: ModelInfo[] }>();

async function cachedModels(c: Anthropic, apiKey: string, baseURL: string | null): Promise<ModelInfo[]> {
  const id = createHash("sha256").update(`${baseURL ?? ""}\n${apiKey}`).digest("hex");
  const hit = modelCache.get(id);
  if (hit !== undefined && Date.now() - hit.at < MODELS_TTL_MS) return hit.models;
  const models = await listModels(c);
  if (modelCache.size >= 8) modelCache.clear();
  modelCache.set(id, { at: Date.now(), models });
  return models;
}

async function defaultModel(c: Anthropic): Promise<string> {
  try {
    return (await haikuModels(c))[0] ?? FALLBACK_MODEL;
  } catch {
    return FALLBACK_MODEL;
  }
}

// Reading.

const Output = {
  spent_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s)),
  merchant: z.string().trim().min(1).max(200),
  amount: z.string().regex(/^\d+(\.\d{1,2})?$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
  purpose: z.string().trim().min(1).max(200),
};
const KEYS = ["spent_on", "merchant", "amount", "currency", "category", "purpose"] as const;

function emptyResult(code: "reading_off" | "reading_failed" | "reading_unsupported", message: string): ReadResult {
  return { fields: {}, filled: [], error: { code, message } };
}

type ImageType = "image/jpeg" | "image/png" | "image/webp" | "image/gif";

async function prepare(file: { contentType: string; bytes: Uint8Array }): Promise<
  { kind: "pdf"; data: string } | { kind: "image"; media: ImageType; data: string } | null
> {
  const sniffed = (await fileTypeFromBuffer(file.bytes))?.mime ?? file.contentType;
  if (sniffed === "application/pdf") return { kind: "pdf", data: Buffer.from(file.bytes).toString("base64") };
  if (sniffed === "image/jpeg" || sniffed === "image/png" || sniffed === "image/webp" || sniffed === "image/gif") {
    return { kind: "image", media: sniffed, data: Buffer.from(file.bytes).toString("base64") };
  }
  return null;
}

export async function readReceipt(
  state: AppState,
  file: { name: string; contentType: string; bytes: Uint8Array },
  categories: string[],
): Promise<ReadResult> {
  try {
    const pool = state.db().sql;
    const stored = await load(pool);
    if (stored.api_key_sealed === null) return emptyResult("reading_off", "Receipt reading is off. An admin can add a key under Settings.");
    const prepared = await prepare(file);
    if (prepared === null) return emptyResult("reading_unsupported", "This photo type cannot be read automatically, fill in the details.");
    const c = await client(await openKey(pool, stored.api_key_sealed), stored.base_url);
    const model = stored.model ?? (await defaultModel(c));
    const source =
      prepared.kind === "pdf"
        ? ({ type: "document", source: { type: "base64", media_type: "application/pdf", data: prepared.data } } as const)
        : ({ type: "image", source: { type: "base64", media_type: prepared.media, data: prepared.data } } as const);
    const message = await c.messages.create({
      model,
      max_tokens: 1024,
      tools: [
        {
          name: "record_receipt",
          description: "Record the fields read from the receipt. Leave out a field you cannot read.",
          input_schema: {
            type: "object",
            properties: {
              date: { type: "string", description: "Date of purchase, YYYY-MM-DD" },
              merchant: { type: "string", description: "Merchant name" },
              amount: { type: "string", description: "Total paid as a decimal string such as 12.34" },
              currency: { type: "string", description: "ISO 4217 code such as USD" },
              category: { type: "string", enum: categories, description: "Best matching category" },
              purpose: { type: "string", description: "Short description of what was bought" },
            },
          },
        },
      ],
      tool_choice: { type: "tool", name: "record_receipt" },
      messages: [{ role: "user", content: [source, { type: "text", text: "Read this receipt and record it." }] }],
    });
    const block = message.content.find((b) => b.type === "tool_use");
    if (block === undefined || block.type !== "tool_use") return emptyResult("reading_failed", "The receipt could not be read.");
    const input = (typeof block.input === "object" && block.input !== null ? block.input : {}) as Record<string, unknown>;
    const fields: ReadResult["fields"] = {};
    const amount = typeof input.amount === "number" ? String(input.amount) : input.amount;
    const date = Output.spent_on.safeParse(input.date);
    if (date.success) fields.spent_on = date.data;
    const merchant = Output.merchant.safeParse(input.merchant);
    if (merchant.success) fields.merchant = merchant.data;
    const amt = Output.amount.safeParse(amount);
    if (amt.success) fields.amount = amt.data;
    const cur = Output.currency.safeParse(typeof input.currency === "string" ? input.currency.trim().toUpperCase() : input.currency);
    if (cur.success) fields.currency = cur.data;
    if (typeof input.category === "string" && categories.includes(input.category)) fields.category = input.category;
    const purpose = Output.purpose.safeParse(input.purpose);
    if (purpose.success) fields.purpose = purpose.data;
    return { fields, filled: KEYS.filter((k) => fields[k] !== undefined), error: null };
  } catch (error) {
    log.warn("receipt reading failed", { error: error instanceof Error ? error.name : "unknown" });
    return emptyResult("reading_failed", "The receipt could not be read. Check the reading settings and try again.");
  }
}

// Routes.

const PutBody = z.object({
  api_key: z.string().min(1).nullish(),
  model: z.string().min(1).max(200).optional(),
  base_url: z.url().nullish(),
});
const TestBody = z.object({ api_key: z.string().min(1).nullish() });

async function publicView(state: AppState): Promise<{ api_key_set: boolean; model: string; base_url: string | null }> {
  const s = await load(state.db().sql);
  let model = s.model;
  if (model === null) {
    if (s.api_key_sealed === null) model = FALLBACK_MODEL;
    else model = await defaultModel(await client(await openKey(state.db().sql, s.api_key_sealed), s.base_url));
  }
  return { api_key_set: s.api_key_sealed !== null, model, base_url: s.base_url };
}

function failureCode(error: unknown): string {
  // An API error comes only from a client, so the SDK is loaded when there is one.
  if (sdk !== undefined && error instanceof sdk.default.APIError) {
    if (error.status === 401 || error.status === 403) return "invalid_key";
    return "upstream_error";
  }
  return "unreachable";
}

export function readingRoutes(app: Hono<OmzEnv>, state: AppState): void {
  app.get("/api/v1/expenses/reading", async (c) => {
    actorOf(c).require(ADMIN);
    return c.json(await publicView(state));
  });
  app.put("/api/v1/expenses/reading", async (c) => {
    const actor = actorOf(c);
    actor.require(ADMIN);
    const body = await jsonBody(c, PutBody);
    // The body reader folds null into absent; the raw value tells them apart.
    const raw = jsonValue(c) as Record<string, unknown>;
    const pool = state.db().sql;
    const current = await load(pool);
    const next: Stored = { ...current };
    if (raw.api_key === null) next.api_key_sealed = null;
    else if (body.api_key !== undefined && body.api_key !== null) next.api_key_sealed = await sealKey(pool, body.api_key);
    if (body.model !== undefined) next.model = body.model;
    if (raw.base_url === null) next.base_url = null;
    else if (body.base_url !== undefined && body.base_url !== null) next.base_url = body.base_url;
    await pool.begin(async (tx) => {
      await settings.set(tx, READING_SETTING, next);
      await audit.record(tx, actor, "expenses.reading.set", "expenses.reading", {
        api_key_changed: raw.api_key !== undefined,
        model: next.model,
      });
    });
    return c.json(await publicView(state));
  });
  app.post("/api/v1/expenses/reading/test", async (c) => {
    actorOf(c).require(ADMIN);
    const body = await jsonBody(c, TestBody);
    const pool = state.db().sql;
    const stored = await load(pool);
    const key = body.api_key ?? (stored.api_key_sealed === null ? null : await openKey(pool, stored.api_key_sealed));
    if (key === null) return c.json({ ok: false, code: "reading_off" });
    try {
      return c.json({ ok: true, models: await haikuModels(await client(key, stored.base_url)) });
    } catch (error) {
      return c.json({ ok: false, code: failureCode(error) });
    }
  });
  app.get("/api/v1/expenses/reading/models", async (c) => {
    actorOf(c).require(ADMIN);
    const pool = state.db().sql;
    const stored = await load(pool);
    if (stored.api_key_sealed === null) return c.json({ models: [], default: FALLBACK_MODEL });
    const apiKey = await openKey(pool, stored.api_key_sealed);
    try {
      const listed = await cachedModels(await client(apiKey, stored.base_url), apiKey, stored.base_url);
      return c.json({ models: listed.map((m) => m.id), default: haikuOf(listed)[0] ?? FALLBACK_MODEL });
    } catch {
      return c.json({ models: [], default: FALLBACK_MODEL });
    }
  });
}

// OpenAPI.

const json = <S extends z.ZodType>(schema: S) => ({ content: { "application/json": { schema } } });

export function registerReadingPaths(registry: OpenApiRegistry): void {
  const tags = ["expenses"];
  const View = registry.register(
    "ReadingSettings",
    z.object({
      api_key_set: z.boolean().describe("Whether an API key is stored. The key itself is never returned."),
      model: z.string().describe("The model used to read receipts; the newest Haiku when none is chosen."),
      base_url: z.string().nullable().describe("Custom API base URL, or null for the default."),
    }),
  );
  const Put = registry.register(
    "ReadingSettingsInput",
    z.object({
      api_key: z.string().nullish().describe("The API key. Absent keeps the stored key; null removes it."),
      model: z.string().optional().describe("Model id to use for reading receipts."),
      base_url: z.string().nullish().describe("Custom API base URL; null clears it."),
    }),
  );
  registry.registerPath({
    method: "get",
    path: "/api/v1/expenses/reading",
    tags,
    summary: "Get the receipt reading settings",
    description: "Admin only. Tells whether reading is on (a key is stored) and which model is used. Never returns the key.",
    operationId: "expenses.reading.get",
    responses: { "200": { description: "The settings", ...json(View) } },
  });
  registry.registerPath({
    method: "put",
    path: "/api/v1/expenses/reading",
    tags,
    summary: "Change the receipt reading settings",
    description:
      "Admin only. Set the Anthropic API key (sealed at rest), the model and an optional base URL. Leave api_key out to keep the stored key; send null to turn reading off.",
    operationId: "expenses.reading.set",
    request: { body: { ...json(Put), required: true } },
    responses: { "200": { description: "The settings after the change", ...json(View) } },
  });
  registry.registerPath({
    method: "post",
    path: "/api/v1/expenses/reading/test",
    tags,
    summary: "Test an API key for receipt reading",
    description:
      "Admin only. Lists models with the given key, or the stored key when none is given. Returns ok, and on failure a code (invalid_key, upstream_error, unreachable, reading_off).",
    operationId: "expenses.reading.test",
    request: { body: { ...json(TestBody.extend({ api_key: z.string().nullish().describe("Key to test; the stored key when absent.") })), required: false } },
    responses: {
      "200": {
        description: "The result",
        ...json(z.object({ ok: z.boolean(), code: z.string().optional(), models: z.array(z.string()).optional() })),
      },
    },
  });
  registry.registerPath({
    method: "get",
    path: "/api/v1/expenses/reading/models",
    tags,
    summary: "List the models available for receipt reading",
    description: "Admin only. Model ids the stored key can use, and the default (newest Haiku). Empty when no key is stored.",
    operationId: "expenses.reading.models",
    responses: { "200": { description: "The models", ...json(z.object({ models: z.array(z.string()), default: z.string() })) } },
  });
}
