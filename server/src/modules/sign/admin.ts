// Running Sign: `sign.info` for everyone, and the `sign.admin_*` operations: install, on and off, remove,
// reconfigure (webhook address, SMTP), people and the signing certificate.
// Logs, backups and restores are `services.logs`, `services.backup` and `services.restore` of module `sign`.

import { type Context, Hono } from "hono";
import { z } from "zod";

import {
  type Actor,
  type AppState,
  OmzError,
  type OmzEnv,
  actorOf,
  audit,
  fromValue,
  json,
  jsonBody,
  SerdeError,
  serde,
  settings,
  string,
  value,
} from "../../core/index.ts";
import { type Health, images } from "../../lib/runtime/index.ts";
import { caller, requireAdmin } from "./api.ts";
import { type Certificate, current as currentCertificate, replace as replaceCertificate, reset as resetCertificate } from "./cert.ts";
import { counts as documentCounts } from "./documents.ts";
import {
  HOOK_URL_SETTING,
  PUBLIC_URL_SETTING_SIGN,
  type Phase,
  type Smtp,
  SmtpSchema,
  type State as Engine,
  hasSmtp,
  loadSmtp,
  smtpSerialize,
  health as engineHealth,
  hookUrl as engineHookUrl,
  install as engineInstall,
  load,
  notInstalled,
  reconfigure as engineReconfigure,
  remove as engineRemove,
  setEnabled,
  setSmtp,
  stateBase,
} from "./engine.ts";
import { ADMIN, READ, WRITE } from "./perms.ts";
import { keepCounts, keptCounts, waitingGeneration } from "./waiting.ts";
import { invalid } from "./model.ts";
import { count as peopleCount, sync as peopleSync } from "./people.ts";
import type { Int } from "./value.ts";

type Ctx = Context<OmzEnv>;

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/sign/info", (c) => info(state, c));
  app.get("/api/v1/sign/admin/status", (c) => adminStatus(state, c));
  app.post("/api/v1/sign/admin/install", (c) => adminInstall(state, c));
  app.post("/api/v1/sign/admin/enable", (c) => adminEnable(state, c));
  app.post("/api/v1/sign/admin/disable", (c) => adminDisable(state, c));
  app.post("/api/v1/sign/admin/remove", (c) => adminRemove(state, c));
  app.post("/api/v1/sign/admin/reconfigure", (c) => adminReconfigure(state, c));
  app.post("/api/v1/sign/admin/sync", (c) => adminSync(state, c));
  app.get("/api/v1/sign/admin/certificate", (c) => adminCertificateGet(state, c));
  app.put("/api/v1/sign/admin/certificate", (c) => adminCertificateSet(state, c));
  app.delete("/api/v1/sign/admin/certificate", (c) => adminCertificateReset(state, c));
  return app;
}

/** Whether you have an account in the engine. */
export interface You {
  ready: boolean;
}

/** What you may do. */
export interface Can {
  read: boolean;
  write: boolean;
  admin: boolean;
}

/** How many of your documents have each status. */
export interface Counts {
  draft: Int;
  pending: Int;
  completed: Int;
  declined: Int;
  voided: Int;
}

/** Sign for its users. */
export interface Info {
  /** `installing`, `running`, `stopped` or `failed`. */
  status: string;
  enabled: boolean;
  /** Where recipients open signing links. */
  public_url: string | null;
  /** Whether the server can email recipients (distribution email). */
  email: boolean;
  you: You;
  can: Can;
  counts: Counts | null;
}


/** One count of `documents::counts`, a map from status to number. */
function countOf(all: unknown, key: string): Int {
  if (all instanceof Map) {
    const held: unknown = all.get(key);
    return typeof held === "number" || typeof held === "bigint" ? held : 0;
  }
  if (all !== null && typeof all === "object" && Object.hasOwn(all, key)) {
    const held = (all as Record<string, unknown>)[key];
    return typeof held === "number" || typeof held === "bigint" ? held : 0;
  }
  return 0;
}

async function info(app: AppState, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  actor.require(READ);
  const state = await load(app);
  if (state.phase === "absent") throw notInstalled();
  let status: string;
  if (state.phase === "installing") status = "installing";
  else if (state.phase === "failed") status = "failed";
  else if (state.enabled) status = "running";
  else status = "stopped";
  let counts: Counts | null = null;
  let ready = false;
  // The SMTP setting is a database read of its own; it runs beside the engine's calls and fails as it did after them.
  const email = hasSmtp(app);
  email.catch(() => undefined);
  if (status === "running") {
    // A person's counts read in the last 30 s are reused until any document changes (the waiting list's memory).
    const person = actor.person();
    const key = JSON.stringify([stateBase(state), state.public_url ?? null]);
    const at = performance.now();
    const since = waitingGeneration();
    const kept = person === undefined || person === null ? null : keptCounts(person, key, at);
    const me = kept !== null ? null : await caller(app, actor, "Read", c.req.raw.signal).catch(() => null);
    if (kept !== null || me !== null) {
      ready = true;
      const all: unknown = kept ?? (await documentCounts(me as NonNullable<typeof me>).catch(() => null));
      if (all !== null && kept === null && person !== undefined && person !== null) keepCounts(person, key, since, all, at);
      if (all !== null) {
        counts = {
          draft: countOf(all, "draft"),
          pending: countOf(all, "pending"),
          completed: countOf(all, "completed"),
          declined: countOf(all, "declined"),
          voided: countOf(all, "voided"),
        };
      }
    }
  }
  const answer: Info = {
    status,
    enabled: state.enabled,
    public_url: state.public_url ?? null,
    email: await email,
    you: { ready },
    can: { read: actor.can(READ), write: actor.can(WRITE), admin: actor.can(ADMIN) },
    counts,
  };
  return json(c, answer);
}

/** A problem an admin can fix. */
export interface Problem {
  code: string;
  message: string;
  hint: string;
}

/** Sign as an admin sees it. */
export interface AdminStatus {
  phase: Phase;
  enabled: boolean;
  /** What an installation is doing now. */
  step: string | null;
  error: string | null;
  /** The pinned engine image. */
  image: string;
  /** `ready`, `starting`, `stopped` or `missing`. */
  health: string;
  public_url: string | null;
  /** Where the engine sends its webhooks. */
  hook_url: string | null;
  /** SMTP server the engine mails through; the password is never shown. */
  smtp: Smtp | null;
  /** How many people have a signing account. */
  people: number;
  certificate: Certificate | null;
  problem: Problem | null;
}

export function healthName(health: Health): string {
  switch (health) {
    case "Ready":
      return "ready";
    case "Starting":
      return "starting";
    case "Stopped":
      return "stopped";
    case "Missing":
      return "missing";
  }
  return "missing";
}

/** What an admin should look at, if anything. */
function make(code: string, message: string, hint: string): Problem {
  return { code, message, hint };
}

export function problem(engine: Engine, health: Health, hookUrl: string | null): Problem | null {
  if (engine.phase === "failed") {
    return make(
      "sign_install_failed",
      "the installation failed",
      "Read the error and services.logs sign, then install again.",
    );
  }
  if (engine.phase === "installed" && engine.enabled && (health === "Missing" || health === "Stopped")) {
    return make(
      "sign_engine_down",
      "the signing engine does not run",
      "The server starts it again within a minute; services.logs sign shows why it stopped.",
    );
  }
  if (engine.phase === "installed" && engine.enabled && hookUrl === null) {
    return make(
      "sign_no_webhooks",
      "the engine cannot tell the server when people sign, so no notifications",
      "Set [runtime] daemon_address in server.toml, or sign.admin_reconfigure with a hook_url.",
    );
  }
  return null;
}

/** `signal`: the request's, which kills the runtime's health check when the client goes away. */
async function statusOf(app: AppState, signal: AbortSignal): Promise<AdminStatus> {
  const state = await load(app);
  const health: Health = state.phase === "absent" ? "Missing" : await engineHealth(app, signal);
  const hookUrl = (await engineHookUrl(app)) ?? null;
  const kept = await loadSmtp(app);
  const smtp = kept === null ? null : (smtpSerialize(kept) as Smtp);
  const found = problem(state, health, hookUrl);
  return {
    phase: state.phase,
    enabled: state.enabled,
    step: state.step ?? null,
    error: state.error ?? null,
    image: images.DOCUMENSO,
    health: healthName(health),
    public_url: state.public_url ?? null,
    hook_url: hookUrl,
    smtp,
    people: await peopleCount(app),
    certificate: (await currentCertificate(app).catch(() => null)) ?? null,
    problem: found,
  };
}

async function note(app: AppState, actor: Actor, action: string, data: unknown): Promise<void> {
  await audit.record(app.db().sql, actor, action, "sign", data);
}

async function adminStatus(app: AppState, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  requireAdmin(actor);
  return json(c, await statusOf(app, c.req.raw.signal));
}

async function adminInstall(app: AppState, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  requireAdmin(actor);
  await engineInstall(app);
  await note(app, actor, "sign.install", {});
  return json(c, await statusOf(app, c.req.raw.signal), 202);
}

async function adminEnable(app: AppState, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  requireAdmin(actor);
  await setEnabled(app, "On", c.req.raw.signal);
  await note(app, actor, "sign.enable", {});
  return json(c, await statusOf(app, c.req.raw.signal));
}

async function adminDisable(app: AppState, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  requireAdmin(actor);
  await setEnabled(app, "Off", c.req.raw.signal);
  await note(app, actor, "sign.disable", {});
  return json(c, await statusOf(app, c.req.raw.signal));
}

async function adminRemove(app: AppState, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  requireAdmin(actor);
  await engineRemove(app, c.req.raw.signal);
  await note(app, actor, "sign.remove", {});
  return json(c, await statusOf(app, c.req.raw.signal));
}

/** What `sign.admin_reconfigure` changes. */
export interface Reconfigure {
  /** Where the engine sends webhooks; empty goes back to the daemon's own address. */
  hook_url?: string | null;
  /**
   * Where recipients open signing links, when they reach the Sign host at another address.
   * That can be a router's port forward or a proxy in front of the server.
   * Empty goes back to the Sign host's own address.
   */
  public_url?: string | null;
  /** The SMTP server for email distribution; `null` keeps it, `{}` without host forgets it. */
  smtp?: unknown;
}

/** `Option<T>` as serde reads it: absent or `null` is `None`. */
function option<T extends z.ZodType>(schema: T) {
  return schema.nullish();
}

export const ReconfigureSchema = serde(
  z
    .object({
      hook_url: option(string()).describe(
        "Where the engine sends webhooks; empty goes back to the daemon's own address.",
      ),
      public_url: option(string()).describe(
        "Where recipients open signing links, when they reach the Sign host at another address.\n" +
          "That can be a router's port forward or a proxy in front of the server.\n" +
          "Empty goes back to the Sign host's own address.",
      ),
      // `Option<Value>`: absent or `null` keeps the SMTP server.
      smtp: option(value()).describe(
        "The SMTP server for email distribution; `null` keeps it, `{}` without host forgets it.",
      ),
    })
    .strict(),
  { name: "Reconfigure" },
).describe("What `sign.admin_reconfigure` changes.");

function smtpError(message: string): OmzError {
  return invalid("smtp", message);
}

/**
 * `serde_json::from_value::<Smtp>` of the `smtp` value (core's `fromValue`): its errors carry no line and column.
 * Only objects with a host get here.
 */
export function decodeSmtp(smtp: unknown): Smtp {
  try {
    return fromValue(SmtpSchema, smtp) as Smtp;
  } catch (error) {
    if (error instanceof SerdeError) throw smtpError(error.message);
    throw error;
  }
}

function isHttp(url: string): boolean {
  return url === "" || url.startsWith("http://") || url.startsWith("https://");
}

async function adminReconfigure(app: AppState, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  const body: Reconfigure = await jsonBody(c, ReconfigureSchema);
  requireAdmin(actor);
  if (body.hook_url != null) {
    if (!isHttp(body.hook_url)) throw invalid("hook_url", "is an http(s) address");
    await settings.set(app.db().sql, HOOK_URL_SETTING, body.hook_url);
  }
  if (body.public_url != null) {
    if (!isHttp(body.public_url)) throw invalid("public_url", "is an http(s) address");
    await settings.set(app.db().sql, PUBLIC_URL_SETTING_SIGN, body.public_url);
  }
  if (body.smtp != null) {
    const smtp = body.smtp;
    const host =
      typeof smtp === "object" && !Array.isArray(smtp) && Object.hasOwn(smtp as object, "host")
        ? (smtp as Record<string, unknown>).host
        : undefined;
    const forget = typeof host !== "string" || host === "";
    await setSmtp(app, forget ? null : decodeSmtp(smtp));
  }
  await engineReconfigure(app, c.req.raw.signal);
  await note(app, actor, "sign.reconfigure", { hook_url: body.hook_url ?? null, public_url: body.public_url ?? null });
  return json(c, await statusOf(app, c.req.raw.signal));
}

/** `{people}`. */
export interface Synced {
  people: number;
}

async function adminSync(app: AppState, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  requireAdmin(actor);
  if ((await load(app)).phase !== "installed") throw notInstalled();
  const answer: Synced = { people: await peopleSync(app) };
  return json(c, answer);
}

function noCertificate(): OmzError {
  return OmzError.notFound("signing certificate");
}

async function adminCertificateGet(app: AppState, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  requireAdmin(actor);
  const found = await currentCertificate(app);
  if (found === null || found === undefined) throw noCertificate();
  return json(c, found);
}

/** A PKCS#12 file and its passphrase. */
export interface CertificateBody {
  /** The .p12 or .pfx file, base64. */
  p12_base64: string;
  passphrase: string;
}

export const CertificateBodySchema = serde(
  z.object({ p12_base64: string().describe("The .p12 or .pfx file, base64."), passphrase: string() }).strict(),
  { name: "CertificateBody" },
).describe("A PKCS#12 file and its passphrase.");

async function applyCertificate(app: AppState, signal: AbortSignal): Promise<void> {
  const state = await load(app);
  if (state.phase === "installed" && state.enabled) await engineReconfigure(app, signal);
}

async function adminCertificateSet(app: AppState, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  const body: CertificateBody = await jsonBody(c, CertificateBodySchema);
  requireAdmin(actor);
  const described = await replaceCertificate(app, body.p12_base64, body.passphrase);
  await applyCertificate(app, c.req.raw.signal);
  await note(app, actor, "sign.certificate_set", { sha256: described.sha256, subject: described.subject });
  return json(c, described);
}

async function adminCertificateReset(app: AppState, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  requireAdmin(actor);
  await resetCertificate(app);
  await applyCertificate(app, c.req.raw.signal);
  await note(app, actor, "sign.certificate_reset", {});
  const found = await currentCertificate(app);
  if (found === null || found === undefined) throw noCertificate();
  return json(c, found);
}
