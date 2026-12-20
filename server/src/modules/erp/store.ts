// The ERP engine's state, kept in `omz.settings` with its secrets encrypted.

import { z } from "zod";

import { type AppState, datetime, decodeBase64, deserializeJson, OmzError, serde, settings } from "../../core/index.ts";
import * as crypto from "./crypto.ts";

export const ENGINE_SETTING = "erp.engine";
// Overrides the address people open the ERP at, such as `https://erp.example.com`.
export const URL_SETTING = "erp.url";
// Where the ERP sends its webhooks; the daemon's internal listener at the daemon's address when unset.
export const HOOK_URL_SETTING = "erp.hook_url";
// The ERP role map: Omegastar Zero permission to `ERPNext` roles.
export const ROLE_MAP_SETTING = "erp.role_map";

// `absent`: not installed. `failed`: the last install or restore failed; `error` says why.
export type Phase = "absent" | "installing" | "installed" | "failed";

// The company the ERP keeps the books of.
export interface Company {
  name: string;
  // Short code used in account and document names; from the name's initials when absent.
  abbr: string | null;
  // ISO 4217 code, `USD` when absent.
  currency: string | null;
  // Country name as `ERPNext` knows it, `United States` when absent.
  country: string | null;
  // IANA time zone, `UTC` when absent.
  timezone: string | null;
}

// `Company` as serde reads it: no `deny_unknown_fields`, each `Option` missing or null as `undefined`.
// `.describe()` only documents it (OpenAPI); parsing and the serde metadata stay.
export const CompanySchema = serde(
  z.object({
    name: z.string(),
    abbr: z
      .string()
      .nullish()
      .describe("Short code used in account and document names; from the name's initials when absent."),
    currency: z.string().nullish().describe("ISO 4217 code, `USD` when absent."),
    country: z.string().nullish().describe("Country name as `ERPNext` knows it, `United States` when absent."),
    timezone: z.string().nullish().describe("IANA time zone, `UTC` when absent."),
  }),
  { name: "Company" },
).describe("The company the ERP keeps the books of.");

// A company as `CompanySchema` reads it, with every `None` as null in serde's field order.
export function companyOf(company: z.output<typeof CompanySchema>): Company {
  return {
    name: company.name,
    abbr: company.abbr ?? null,
    currency: company.currency ?? null,
    country: company.country ?? null,
    timezone: company.timezone ?? null,
  };
}

// Everything the engine needs that must not leak.
export interface Secrets {
  db_root: string;
  redis: string;
  admin: string;
  hook: string;
  // `api_key:api_secret` of the OMZ service account inside `ERPNext`.
  service_key: string | null;
  // The Keycloak client secret of the ERP sign-in.
  sso: string | null;
}

// `Secrets` as serde reads them.
const SecretsSchema = serde(
  z.object({
    db_root: z.string(),
    redis: z.string(),
    admin: z.string(),
    hook: z.string(),
    service_key: z.string().nullish(),
    sso: z.string().nullish(),
  }),
  { name: "Secrets" },
);

export function secretsGenerate(): Secrets {
  return {
    db_root: crypto.token(),
    redis: crypto.token(),
    admin: crypto.token(),
    hook: crypto.token(),
    service_key: null,
    sso: null,
  };
}

export interface Engine {
  phase: Phase;
  // Whether it should run; `erp.disable` stops it and keeps the data.
  enabled: boolean;
  step: string | null;
  error: string | null;
  company: Company | null;
  // The address people open the ERP at, as configured on the site.
  url: string | null;
  // Where the daemon reaches the ERP's web front: `host:port`.
  upstream: string | null;
  // The ERP image the site was last migrated on.
  image: string | null;
  // RFC 3339, as chrono wrote it.
  installed_at: string | null;
  // `Secrets` as base64 AES-256-GCM.
  secrets: string | null;
}

// `Engine::default()`.
export function engineDefault(): Engine {
  return {
    phase: "absent",
    enabled: false,
    step: null,
    error: null,
    company: null,
    url: null,
    upstream: null,
    image: null,
    installed_at: null,
    secrets: null,
  };
}

// `Engine` follows serde's rules when read from the setting.
// `phase` and `enabled` are required because the struct lacks `#[serde(default)]`.
// Optional fields may be missing or null.
// `upstream` and `image` use `#[serde(default)]`, which has the same effect for `Option` fields.
export const EngineSchema = serde(
  z.object({
    phase: serde(z.enum(["absent", "installing", "installed", "failed"]), { name: "Phase" }),
    enabled: z.boolean(),
    step: z.string().nullish(),
    error: z.string().nullish(),
    company: CompanySchema.nullish(),
    url: z.string().nullish(),
    upstream: serde(z.string().nullish(), { default: true }),
    image: serde(z.string().nullish(), { default: true }),
    installed_at: datetime().nullish(),
    secrets: z.string().nullish(),
  }),
  { name: "Engine" },
);

type EngineRead = Omit<z.output<typeof EngineSchema>, "company"> & { company?: Company | z.output<typeof CompanySchema> | null };

// The engine with every field serde writes, in the order it writes them, each `None` as null.
function engineFrom(engine: EngineRead): Engine {
  const company = engine.company;
  return {
    phase: engine.phase,
    enabled: engine.enabled,
    step: engine.step ?? null,
    error: engine.error ?? null,
    company: company === null || company === undefined ? null : companyOf(company),
    url: engine.url ?? null,
    upstream: engine.upstream ?? null,
    image: engine.image ?? null,
    installed_at: engine.installed_at ?? null,
    secrets: engine.secrets ?? null,
  };
}

export async function load(state: AppState): Promise<Engine> {
  const stored = await settings.get(state.db().pool(), ENGINE_SETTING, EngineSchema);
  return stored === undefined ? engineDefault() : engineFrom(stored);
}

export async function save(state: AppState, engine: Engine): Promise<void> {
  await settings.set(state.db().pool(), ENGINE_SETTING, engineFrom(engine));
}

// Loads, changes and saves the engine state.
export async function update(state: AppState, change: (engine: Engine) => void): Promise<Engine> {
  const engine = await load(state);
  change(engine);
  await save(state, engine);
  return engine;
}

export async function seal(state: AppState, keep: Secrets): Promise<string> {
  const plain = new TextEncoder().encode(
    JSON.stringify({
      db_root: keep.db_root,
      redis: keep.redis,
      admin: keep.admin,
      hook: keep.hook,
      service_key: keep.service_key ?? null,
      sso: keep.sso ?? null,
    }),
  );
  return crypto.b64Encode(await crypto.encrypt(state, plain));
}

export async function secrets(state: AppState, engine: Engine): Promise<Secrets> {
  const encoded = engine.secrets;
  if (encoded === null || encoded === undefined) {
    throw notInstalled();
  }
  let sealed: Uint8Array;
  try {
    sealed = decodeBase64(encoded);
  } catch (error) {
    throw crypto.failedWith("the saved secrets are not base64", error);
  }
  const plain = await crypto.decrypt(state, sealed);
  let read: z.output<typeof SecretsSchema>;
  try {
    // `serde_json::from_slice`.
    read = deserializeJson(plain, SecretsSchema);
  } catch (error) {
    throw OmzError.json(error);
  }
  return {
    db_root: read.db_root,
    redis: read.redis,
    admin: read.admin,
    hook: read.hook,
    service_key: read.service_key ?? null,
    sso: read.sso ?? null,
  };
}

export function notInstalled(): OmzError {
  return OmzError.domain(
    409,
    "erp_not_installed",
    "the ERP is not installed",
    "An admin installs it with erp.admin_install (omzero erp admin install).",
  );
}
