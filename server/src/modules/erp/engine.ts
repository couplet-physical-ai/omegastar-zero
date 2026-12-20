// Installing and running the ERP: the runtime service, its host, the site with the company's books, sign-in,
// the role map, the service account and the webhooks. Changes run one at a time, in the background.

import { readFile, writeFile } from "node:fs/promises";

import { z } from "zod";

import { OmzError, SocketAddr, fromStr, jsonText, logger, nowTimestamp, serde, settings, sortKeys, string, value } from "../../core/index.ts";
import type { AppState, IpAddr } from "../../core/index.ts";
import { Health, images } from "../../lib/runtime/index.ts";
import { announce, registerModule } from "../identity/index.ts";
import { podUrl } from "../services/index.ts";
import { endpoints, hostnames } from "../setup/index.ts";
import type { Setup } from "../setup/index.ts";
import { detached, requestSignal, sleep } from "./cancel.ts";
import * as crypto from "./crypto.ts";
import { Frappe } from "./frappe.ts";
import type { Json, JsonMap } from "./frappe.ts";
import { access } from "./index.ts";
import * as keys from "./keys.ts";
import { ErpError } from "./model.ts";
import { JOB_DIR, Place, backupsDir, failed, spec, tailLines } from "./service.ts";
import type { JobOutput } from "./service.ts";
import * as sso from "./sso.ts";
import type { Sso } from "./sso.ts";
import * as store from "./store.ts";
import type { Company, Engine, Secrets } from "./store.ts";
import { forgetWorkflows } from "./workflows.ts";

/** The service host registry's name for the ERP, and its host prefix. */
export const HOST = "erp";
export const DEFAULT_UPSTREAM = "127.0.0.1:8580";
const NEW_SITE_LIMIT_MS = 30 * 60_000;
const STEP_LIMIT_MS = 15 * 60_000;
const BACKUP_LIMIT_MS = 3_600_000;

let SETUP: Setup | null = null;
let BUSY = false;

const log = logger("omz_erp::engine");

function info(message: string, fields?: Record<string, unknown>): void {
  log.info(message, fields);
}

function warn(message: string, fields?: Record<string, unknown>): void {
  log.warn(message, fields);
}

/** A service host, as the setup module's registry keeps it. */
type Entry = hostnames.Entry;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}


/** Where the daemon calls the ERP. */
export function baseUrl(engine: Engine): string {
  return `http://${engine.upstream ?? DEFAULT_UPSTREAM}`;
}

/** The ERP as the OMZ service account, for provisioning people and configuring the site. */
export async function service(state: AppState, engine: Engine): Promise<Frappe> {
  let secrets: Secrets;
  try {
    secrets = await store.secrets(state, engine);
  } catch (error) {
    throw asErp(error);
  }
  const key = secrets.service_key;
  if (key === null || key === undefined) {
    throw new ErpError({
      kind: "Core",
      error: OmzError.domain(
        409,
        "erp_not_configured",
        "the ERP has no service account yet",
        "An admin runs erp.admin_install again to finish the installation.",
      ),
    });
  }
  return new Frappe(baseUrl(engine), key);
}

/** A core error as the ERP's, as `?` turns one into `ErpError::Core`. */
function asErp(error: unknown): unknown {
  return error instanceof OmzError ? new ErpError({ kind: "Core", error }) : error;
}

/** Where people open `entry`: its host under `domain`, else the dedicated port at `address`. */
export function viewUrl(entry: Entry, domain: string | null, address: IpAddr): string {
  if (domain !== null) {
    return `https://${entry.prefix}.${domain}`;
  }
  return `https://${new SocketAddr(address, entry.port).toString()}`;
}

/** A setting holding a string, as `settings::get::<String>` reads it; `null` when unset. */
async function textSetting(state: AppState, key: string): Promise<string | null> {
  return (await settings.get(state.db().sql, key, string())) ?? null;
}

/** The address people open the ERP at: the `erp.url` setting, else its service host. */
export async function publicUrl(state: AppState): Promise<string | null> {
  const url = await textSetting(state, store.URL_SETTING);
  if (url !== null) {
    return url.replace(/\/+$/, "");
  }
  const entries = await hostnames.list(state);
  const entry = entries.find((found: Entry) => found.service === HOST);
  if (entry === undefined) {
    return null;
  }
  const setup = SETUP;
  if (setup === null) {
    return null;
  }
  return viewUrl(entry, setup.currentDomain() ?? null, setup.address());
}

/** Remembers the running setup, for the domain and address the ERP's host follows. */
export function remember(setup: Setup): void {
  if (SETUP !== null) {
    warn("the ERP already knows the setup");
    return;
  }
  SETUP = setup;
}

export function busy(): OmzError {
  return OmzError.conflict("erp_busy", "another ERP change is running");
}

/** Takes the lock every ERP change holds; answers the function that gives it back. */
function claim(): () => void {
  if (BUSY) {
    throw busy();
  }
  BUSY = true;
  let held = true;
  return () => {
    if (held) {
      held = false;
      BUSY = false;
    }
  };
}

/** What `erp.admin_install` takes. */
export interface InstallRequest {
  company: Company;
}

/** The body of `erp.admin_install`; the company's own fields may carry more, which serde ignored. */
export const InstallRequestSchema = serde(z.strictObject({ company: store.CompanySchema }), {
  name: "InstallRequest",
}).describe("What `erp.admin_install` takes.");

export function checkCompany(company: Company): void {
  if (company.name.trim() === "") {
    throw OmzError.field("erp_invalid", "company.name", "A company name is required");
  }
}

/** Starts installing; the work runs in the background and `erp.admin_status` follows it. */
export async function install(state: AppState, request: InstallRequest): Promise<Engine> {
  const release = claim();
  let secrets: Secrets;
  let engine: Engine;
  try {
    const current = await store.load(state);
    if (current.phase === "installed") {
      release();
      return current;
    }
    checkCompany(request.company);
    secrets =
      current.secrets !== null && current.secrets !== undefined
        ? await store.secrets(state, current)
        : store.secretsGenerate();
    const sealed = await store.seal(state, secrets);
    engine = await store.update(state, (saved) => {
      saved.phase = "installing";
      saved.enabled = true;
      saved.step = "starting";
      saved.error = null;
      saved.company = structuredClone(request.company);
      saved.secrets = sealed;
    });
  } catch (error) {
    release();
    throw error;
  }
  // `tokio::spawn`: the installation goes on when the client that asked for it goes away.
  void detached(async () => {
    try {
      await runInstall(state, secrets);
    } catch (error) {
      warn("the ERP installation failed", { error: describe(error) });
      try {
        await store.update(state, (saved) => {
          saved.phase = "failed";
          saved.error = describe(error);
        });
      } catch (saving) {
        warn("cannot record the failed installation", { error: describe(saving) });
      }
    } finally {
      release();
    }
  });
  return engine;
}

async function step(state: AppState, text: string): Promise<void> {
  info("ERP installation", { step: text });
  await store.update(state, (saved) => {
    saved.step = text;
  });
}

async function runInstall(state: AppState, secrets: Secrets): Promise<void> {
  const place = new Place(state.config());
  await startAtAddress(state, place, secrets);
  await step(state, "creating the books");
  finished("create the site", await place.job("new-site", ["new-site"], NEW_SITE_LIMIT_MS));
  await step(state, "configuring sign-in, roles and the company");
  await configure(state, place, "Issue");
  await store.update(state, (saved) => {
    saved.phase = "installed";
    saved.step = null;
    saved.error = null;
    saved.installed_at = nowTimestamp();
  });
  info("the ERP is installed");
}

/** Starts the processes, gives them their host and waits until the backend takes commands. */
async function startAtAddress(state: AppState, place: Place, secrets: Secrets): Promise<void> {
  await step(state, "starting the ERP");
  await place.up(secrets);
  await step(state, "giving the ERP its address");
  let entry: Entry;
  try {
    entry = await endpoints.serveOnHost(state, HOST, HOST, spec(secrets), "http", { signal: requestSignal() });
  } catch (error) {
    throw failed("get an address", describe(error));
  }
  await store.update(state, (saved) => {
    saved.upstream = entry.upstream;
    saved.image = images.ERP;
  });
  await place.waitReady();
}

function finished(what: string, output: JobOutput): void {
  if (!output.success) {
    throw failed(what, tailLines(output.log));
  }
}

/** What the site configuration answers: every field `#[serde(default)] Option<String>`. */
export const ConfiguredSchema = serde(
  z.object({
    company: serde(z.string().nullish(), { default: true }),
    currency: serde(z.string().nullish(), { default: true }),
    service_key: serde(z.string().nullish(), { default: true }),
  }),
  { name: "Configured" },
);
export type Configured = z.output<typeof ConfiguredSchema>;

/** Whether configuring the site also issues the service account a new key. */
export type ServiceKey = "Issue" | "Keep";

/** What the bridge's `configure` applies to the site. */
export class SiteConfig {
  company: Company | null;
  url: string | null;
  sso: Sso | null;
  /** Where webhooks go, and the secret they are signed with. */
  hook: [string, string] | null;
  roleMap: Json | null;

  constructor(fields: Partial<Pick<SiteConfig, "company" | "url" | "sso" | "hook" | "roleMap">> = {}) {
    this.company = fields.company ?? null;
    this.url = fields.url ?? null;
    this.sso = fields.sso ?? null;
    this.hook = fields.hook ?? null;
    this.roleMap = fields.roleMap ?? null;
  }

  /** The input of the bridge's `configure`, its keys in the order the server writes them. */
  json(key: ServiceKey): JsonMap {
    const c = this.company;
    return sortKeys<JsonMap>({
      company:
        c === null
          ? null
          : {
              name: c.name,
              abbr: c.abbr ?? null,
              currency: c.currency ?? null,
              country: c.country ?? null,
              timezone: c.timezone ?? null,
            },
      host_name: this.url,
      role_map: this.roleMap,
      sso: this.sso === null ? null : (this.sso.json() as Json),
      hooks: this.hook === null ? null : { url: this.hook[0], secret: this.hook[1] },
      issue_service_key: key === "Issue",
    });
  }
}

/**
 * Where the ERP sends webhooks: the `erp.hook_url` setting,
 * else the daemon's internal listener at the daemon's address. Without that address, no webhooks.
 */
async function hookUrl(state: AppState): Promise<string | null> {
  const url = await textSetting(state, store.HOOK_URL_SETTING);
  if (url !== null) {
    return url;
  }
  const root = podUrl(state.config());
  return root === null ? null : `${root}/api/v1/erp/hooks`;
}

/**
 * Applies the host name, sign-in, role map and webhooks to the site. With `"Issue"`, as a step
 * in the backend container that also issues the service account's key; else through the service account.
 */
export async function configure(state: AppState, place: Place, key: ServiceKey): Promise<void> {
  try {
    await configureSite(state, place, key);
  } finally {
    // The site may cover other document types with workflows now, so the kept answer goes.
    forgetWorkflows(state);
  }
}

async function configureSite(state: AppState, place: Place, key: ServiceKey): Promise<void> {
  const engine = await store.load(state);
  const secrets = await store.secrets(state, engine);
  const url = await publicUrl(state);
  const ssoSecret = secrets.sso ?? crypto.token();
  const signIn = url === null ? null : await sso.ensure(state, url, ssoSecret);
  secrets.sso = ssoSecret;
  const hook = await hookUrl(state);
  const roleMap = ((await settings.get(state.db().sql, store.ROLE_MAP_SETTING, value())) ?? null) as Json | null;
  const config = new SiteConfig({
    company: engine.company ?? null,
    url,
    sso: signIn,
    hook: hook === null ? null : [hook, secrets.hook],
    roleMap,
  }).json(key);
  const answer = await apply(state, place, engine, config, key);
  let configured: Configured;
  try {
    configured = fromStr(ConfiguredSchema, answer);
  } catch (error) {
    throw failed("read the site configuration", describe(error));
  }
  await keep(state, secrets, configured, url);
}

/** Runs the bridge's `configure` with `config` and answers what it wrote. */
async function apply(
  state: AppState,
  place: Place,
  engine: Engine,
  config: JsonMap,
  key: ServiceKey,
): Promise<string> {
  if (key === "Keep") {
    try {
      const frappe = await service(state, engine);
      const answer = await frappe.call("omz_bridge.api.reconfigure", { config });
      return jsonText(answer);
    } catch (error) {
      throw toCore(error);
    }
  }
  const input = `${JOB_DIR}/configure-in.json`;
  const output = `${JOB_DIR}/configure-out.json`;
  await place.putFile(input, new TextEncoder().encode(jsonText(config)));
  finished("configure the site", await place.job("configure", ["configure", input, output], STEP_LIMIT_MS));
  return place.takeFile(output);
}

/** Saves the secrets, a newly issued service key and the currency the site settled on. */
async function keep(state: AppState, secrets: Secrets, configured: Configured, url: string | null): Promise<void> {
  const serviceKey = configured.service_key;
  if (serviceKey !== null && serviceKey !== undefined) {
    secrets.service_key = serviceKey;
  }
  const sealed = await store.seal(state, secrets);
  await store.update(state, (saved) => {
    saved.secrets = sealed;
    saved.url = url;
    const currency = configured.currency;
    if (currency !== null && currency !== undefined && saved.company !== null && saved.company !== undefined) {
      saved.company.currency = currency;
    }
  });
}

/** The server error an ERP error stands for. */
export function core(error: ErpError): OmzError {
  if (error.error !== null) {
    return error.error;
  }
  return OmzError.invalid(error.code, error.message, error.fields);
}

/** A thrown ERP error as the server's; anything else as it is. */
function toCore(error: unknown): unknown {
  return error instanceof ErpError ? core(error) : error;
}

function installed(engine: Engine): void {
  if (engine.phase !== "installed") {
    throw store.notInstalled();
  }
}

/** Whether the ERP's processes run. */
export type Switch = "On" | "Off";

/** Turns the ERP on or off; the data stays either way. */
export async function setEnabled(state: AppState, sw: Switch): Promise<Engine> {
  const release = claim();
  try {
    const engine = await store.load(state);
    installed(engine);
    const place = new Place(state.config());
    const secrets = await store.secrets(state, engine);
    if (sw === "On") {
      await place.up(secrets);
      await place.waitReady();
    } else {
      await place.down(secrets);
    }
    return await store.update(state, (saved) => {
      saved.enabled = sw === "On";
    });
  } finally {
    release();
  }
}

/**
 * Takes the ERP's processes, host and sign-in client away. The volumes keep the books, so installing again
 * finds them; the secrets stay for that.
 */
export async function remove(state: AppState): Promise<Engine> {
  const release = claim();
  try {
    const engine = await store.load(state);
    if (engine.secrets !== null && engine.secrets !== undefined) {
      const secrets = await store.secrets(state, engine);
      await new Place(state.config()).remove(secrets);
    }
    await forget(state);
    forgetWorkflows(state);
    return await store.update(state, (saved) => {
      saved.phase = "absent";
      saved.enabled = false;
      saved.step = null;
      saved.error = null;
      saved.url = null;
    });
  } finally {
    release();
  }
}

/** Gives up the host, the sign-in client and everyone's key. */
async function forget(state: AppState): Promise<void> {
  try {
    await hostnames.unregister(state, HOST);
  } catch (error) {
    throw failed("give up its address", describe(error));
  }
  try {
    await sso.remove(state);
  } catch (error) {
    warn("cannot remove the ERP sign-in client", { error: describe(error) });
  }
  await state.db().sql.unsafe("DELETE FROM omz.erp_keys", []);
}

/** The runtime's view of the processes. */
export async function health(state: AppState, engine: Engine): Promise<Health> {
  let secrets: Secrets;
  try {
    secrets = await store.secrets(state, engine);
  } catch {
    return Health.Missing;
  }
  return new Place(state.config()).health(secrets);
}

/**
 * Backs up the books and their files and writes them to `file`, one tar archive with the database dump
 * and the public and private files of that backup.
 */
export async function archive(state: AppState, file: string): Promise<void> {
  const release = claim();
  try {
    try {
      await keys.running(state);
    } catch (error) {
      throw toCore(error);
    }
    const place = new Place(state.config());
    finished("back up", await place.job("backup", ["backup"], BACKUP_LIMIT_MS));
    const listed = await place.exec(["omz-erp", "backups"], null);
    const id = backupIds(listed).at(-1);
    if (id === undefined) {
      throw failed("find the new backup", "");
    }
    const dir = backupsDir();
    const names = backupFiles(listed, id);
    const argv = ["tar", "-C", dir, "-cf", "-", "--", ...names];
    const bytes = await place.execBytes(argv);
    try {
      await writeFile(file, bytes);
    } catch (error) {
      throw failed("write the backup", describe(error));
    }
  } finally {
    release();
  }
}

/** Every backup id, oldest first. */
export function backupIds(listing: string): string[] {
  const suffix = "-database.sql.gz";
  const ids: string[] = [];
  for (const raw of listing.split("\n")) {
    const line = raw.trim();
    if (!line.endsWith(suffix)) {
      continue;
    }
    const stem = line.slice(0, line.length - suffix.length);
    const match = /^[0-9_]*/.exec(stem);
    const id = match === null ? "" : match[0];
    if (id.length >= 15) {
      ids.push(id);
    }
  }
  ids.sort();
  return ids.filter((id, index) => index === 0 || ids[index - 1] !== id);
}

/** The files of backup `id` in a listing of the backup directory. */
export function backupFiles(listing: string, id: string): string[] {
  const prefix = `${id}-`;
  return listing
    .split("\n")
    .map((line) => line.trim())
    .filter((name) => name.startsWith(prefix) && !name.includes("/"));
}

/**
 * Replaces the books and their files with the archive `file`, which {@link archive} wrote.
 * Then migrates, configures the site again with a new service key, and forgets every person's key,
 * since the restored books may not hold it.
 */
export async function restore(state: AppState, file: string): Promise<void> {
  const release = claim();
  try {
    try {
      await keys.running(state);
    } catch (error) {
      throw toCore(error);
    }
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await readFile(file));
    } catch (error) {
      throw failed("read the backup", describe(error));
    }
    const place = new Place(state.config());
    const dir = backupsDir();
    await place.exec(["mkdir", "-p", dir], null);
    const unpacked = await place.exec(["tar", "-C", dir, "--no-same-owner", "-xvf", "-"], bytes);
    const id = backupIds(unpacked).at(-1);
    if (id === undefined) {
      throw failed("read the backup", "it holds no database dump");
    }
    finished("restore", await place.job("restore", ["restore", id], BACKUP_LIMIT_MS));
    finished("migrate", await place.job("migrate", ["migrate"], BACKUP_LIMIT_MS));
    await configure(state, place, "Issue");
    await state.db().sql.unsafe("DELETE FROM omz.erp_keys", []);
  } finally {
    release();
  }
}

/** Applies the current address, sign-in, role map and webhooks again. */
export async function reconfigure(state: AppState): Promise<void> {
  const release = claim();
  try {
    const engine = await store.load(state);
    installed(engine);
    await configure(state, new Place(state.config()), "Keep");
  } finally {
    release();
  }
}

/**
 * At start: the ERP's permissions join the catalog, an installed ERP runs (on a new image, migrated),
 * and its address follows the server's domain.
 */
export async function boot(state: AppState): Promise<void> {
  await registerAccess(state);
  try {
    await revive(state);
  } catch (error) {
    warn("cannot start the ERP", { error: describe(error) });
  }
  const setup = SETUP;
  if (setup !== null) {
    await followDomain(state, setup);
  }
}

/** Configures a running ERP for each new domain, until the server stops. */
async function followDomain(state: AppState, setup: Setup): Promise<void> {
  // `watch::Receiver::changed`: a change made while the ERP moves is seen at the next turn.
  let pending = false;
  let wake: (() => void) | null = null;
  setup.domain().subscribe(() => {
    pending = true;
    wake?.();
  });
  for (;;) {
    if (!pending) {
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
    wake = null;
    pending = false;
    try {
      await moveToDomain(state);
    } catch (error) {
      warn("cannot move the ERP to the new address", { error: describe(error) });
    }
  }
}

/** Configures a running ERP for the server's current domain. */
async function moveToDomain(state: AppState): Promise<void> {
  const engine = await store.load(state);
  if (engine.phase !== "installed" || !engine.enabled) {
    return;
  }
  info("the domain changed; configuring the ERP for its new address");
  await reconfigure(state);
}

async function registerAccess(state: AppState): Promise<void> {
  announce(access());
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await registerModule(state, access());
      return;
    } catch (error) {
      warn("cannot register the ERP permissions yet", { error: describe(error) });
    }
    await sleep(30_000);
  }
}

async function revive(state: AppState): Promise<void> {
  const engine = await store.load(state);
  if (engine.phase === "installing") {
    await store.update(state, (saved) => {
      saved.phase = "failed";
      saved.error = "the server stopped during the installation; install again";
    });
    return;
  }
  if (engine.phase !== "installed" || !engine.enabled) {
    return;
  }
  const release = claim();
  try {
    const place = new Place(state.config());
    const secrets = await store.secrets(state, engine);
    const live = new Live(state, place, secrets);
    await rollToPin(live, engine.image ?? null, images.ERP);
  } finally {
    release();
  }
}

/** The steps starting an installed ERP takes, apart from where they run, so their order is testable. */
export interface Roll {
  /** Makes the service's images available while the running pod stays. */
  pull(): Promise<void>;
  /** Applies the service as this release wants it; a new image replaces the pod. */
  up(): Promise<void>;
  /** Waits until the new pod alone runs and takes commands. */
  ready(): Promise<void>;
  migrate(): Promise<JobOutput>;
  /** Records the image the books were migrated on. */
  record(image: string): Promise<void>;
}

/**
 * Starts an installed ERP on the pinned image `pin`. When the books were last migrated on another image,
 * `recorded`, it pulls first, and once the new pod is ready migrates once and records `pin`. A failed migration
 * leaves `recorded` as it was, so the next start migrates again. Answers whether it migrated.
 */
export async function rollToPin(roll: Roll, recorded: string | null, pin: string): Promise<boolean> {
  const changed = recorded !== pin;
  if (changed) {
    // `?recorded`: the Debug text of an `Option<&str>`.
    info("the ERP image changed; pulling it", {
      recorded: recorded === null ? "None" : `Some(${JSON.stringify(recorded)})`,
      image: pin,
    });
    await roll.pull();
  }
  await roll.up();
  if (changed) {
    await migrateTo(roll, pin);
  }
  return changed;
}

/** Migrates the books once the new pod is ready, then records `pin`. */
async function migrateTo(roll: Roll, pin: string): Promise<void> {
  await roll.ready();
  info("migrating the books to the new image", { image: pin });
  finished("migrate", await roll.migrate());
  await roll.record(pin);
}

/** {@link Roll} on the server's runtime and engine state. */
class Live implements Roll {
  constructor(
    private readonly state: AppState,
    private readonly place: Place,
    private readonly secrets: Secrets,
  ) {}

  pull(): Promise<void> {
    return this.place.pull(this.secrets);
  }

  up(): Promise<void> {
    return this.place.up(this.secrets);
  }

  ready(): Promise<void> {
    return this.place.waitReady();
  }

  migrate(): Promise<JobOutput> {
    return this.place.job("migrate", ["migrate"], BACKUP_LIMIT_MS);
  }

  async record(image: string): Promise<void> {
    await store.update(this.state, (engine) => {
      engine.image = image;
    });
  }
}
