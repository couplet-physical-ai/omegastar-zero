import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";

import { Actor, type AppState, type Authenticator, emptyOpenApi, type ModuleSpec, Secret } from "../../core/index.ts";
import { moduleApp, testState } from "../../core/testing.ts";
import { images, Policy, ServiceSpec } from "../../lib/runtime/index.ts";
import { deployment, secret as k3sSecret, service as k3sService } from "../../lib/runtime/k3s.ts";
import { engines, secret as storedSecret, spec as servicesSpec } from "../services/index.ts";
import { adminRoutes } from "./admin.ts";
import { ADMIN_EMAIL, ADMIN_PASSWORD, API_KEY } from "./bootstrap.ts";
import { OWNER_FIELD, TwentyEngine } from "./engine.ts";
import { FakeTwenty } from "./fake-twenty.ts";
import {
  CA_FILE,
  commonEnv,
  crmState,
  currentEngine,
  currentState,
  DATA_VOLUME,
  DRAIN_SECONDS,
  databaseAccess,
  KEEP_MS,
  type InstallState,
  type Inputs,
  load,
  PORT,
  provider,
  REDIS_ARGS,
  SERVER_URL,
  service,
  SERVICE,
  shape,
  stateDefault,
  STORAGE_PATH,
  tick,
} from "./install.ts";
import { crmProvider, type CrmState, setCrmProvider } from "./provider.ts";
import { StandIn } from "./stand-in.ts";

const DB_URL = "postgres://omz_svc_crm_abc123:db-password-1@10.0.0.5:5432/omz_crm";
const APP = "app-secret-value-2";
const ENC = "encryption-key-value-3";
const CA = "-----BEGIN CERTIFICATE-----\nca-text-4\n-----END CERTIFICATE-----";

function given(ca: string | null = null): Inputs {
  return {
    database: { url: new Secret(DB_URL), env: [], ca: ca === null ? null : new Secret(ca) },
    appSecret: new Secret(APP),
    encryptionKey: new Secret(ENC),
    storage_class: null,
    size_gib: 10,
  };
}

const SECRETS = [DB_URL, "db-password-1", APP, ENC, "ca-text-4"];

function env(spec: ServiceSpec, container: string): Map<string, string> {
  const found = [...spec.containers, ...(spec.initContainers ?? [])].find((one) => one.name === container);
  return new Map(found?.env ?? []);
}

/** Settings and modules no CRM pod may carry: sign-in providers, enterprise, billing, outside services. */
const FORBIDDEN = /^(AUTH_(GOOGLE|MICROSOFT|SSO|SAML|OIDC)|.*SSO.*|ENTERPRISE_|BILLING_|SENTRY_|OPENAI_|ANTHROPIC_|SUPPORT_|CAPTCHA_|CLOUDFLARE_|MESSAGING_|CALENDAR_|STORAGE_S3_|LOGIC_FUNCTION_LAMBDA_|AWS_)/u;

describe("the CRM engine's pod", () => {
  test("runs the pinned Twenty image twice and the tree's Redis beside it", () => {
    const spec = service(given());
    expect(images.TWENTY).toBe("docker.io/twentycrm/twenty:v2.74.0");
    expect(images.TWENTY_DIGEST).toBe("sha256:b31a8ac3a15595c615ba304750915e8750f1566abd13e7361c5e6fa2066ba170");
    expect(ServiceSpec.images(spec)).toEqual([images.TWENTY, images.TWENTY, images.REDIS]);
    expect(spec.containers.map((one) => one.name)).toEqual(["twenty", "worker"]);
    expect(spec.initContainers?.map((one) => one.name)).toEqual(["redis"]);
    expect(spec.initContainers?.[0]?.sidecar).toBe(true);
    expect(spec.initContainers?.[0]?.args).toEqual(REDIS_ARGS);
    expect(REDIS_ARGS).toEqual(["--bind", "127.0.0.1", "--port", "6379", "--protected-mode", "yes", "--save", "", "--appendonly", "no", "--maxmemory-policy", "noeviction"]);
  });

  test("the server runs the image's own entry point; the worker runs yarn worker:prod without migrations", () => {
    const spec = service(given());
    const [server, worker] = spec.containers;
    expect(server?.command).toBeUndefined();
    expect(server?.args).toEqual([]);
    expect(server?.readiness).toEqual({ kind: "Http", port: PORT, path: "/healthz" });
    expect(worker?.args).toEqual(["yarn", "worker:prod"]);
    expect(worker?.command?.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
    expect(worker?.command?.[2]).toContain(`http://127.0.0.1:${PORT}/healthz`);
    expect(worker?.command?.[2]?.endsWith('exec "$@"')).toBe(true);
    expect(env(spec, "twenty").get("DISABLE_DB_MIGRATIONS")).toBe("false");
    expect(env(spec, "worker").get("DISABLE_DB_MIGRATIONS")).toBe("true");
    expect(env(spec, "worker").get("DISABLE_CRON_JOBS_REGISTRATION")).toBe("true");
    for (const one of spec.containers) expect(one.memoryMib ?? 0).toBeGreaterThanOrEqual(1536);
  });

  test("with a database certificate the server writes it and then runs the image's entry point", () => {
    const [server, worker] = service(given(CA)).containers;
    expect(server?.command?.[2]).toContain(`> ${CA_FILE}`);
    expect(server?.command?.[2]).toContain('exec /app/entrypoint.sh "$@"');
    expect(server?.args).toEqual(["node", "dist/main"]);
    expect(worker?.command?.[2]).toContain(`> ${CA_FILE}`);
    expect(server?.secretEnv.map(([key]) => key)).toContain("OMZ_DATABASE_CA");
  });

  test("one workspace, no telemetry, no sign-in provider, enterprise or billing setting", () => {
    const spec = service(given());
    for (const name of ["twenty", "worker"]) {
      const vars = env(spec, name);
      expect(vars.get("IS_MULTIWORKSPACE_ENABLED")).toBe("false");
      expect(vars.get("TELEMETRY_ENABLED")).toBe("false");
      expect(vars.get("ANALYTICS_ENABLED")).toBe("false");
      expect(vars.get("IS_BILLING_ENABLED")).toBe("false");
      expect(vars.has("IS_WORKSPACE_CREATION_LIMITED_TO_SERVER_ADMINS")).toBe(false);
      expect(Number(vars.get("API_RATE_LIMITING_SHORT_LIMIT"))).toBeGreaterThanOrEqual(1000);
      expect(Number(vars.get("API_RATE_LIMITING_LONG_LIMIT"))).toBeGreaterThanOrEqual(100000);
      expect(vars.get("SERVER_URL")).toBe(SERVER_URL);
      expect(vars.get("REDIS_URL")).toBe("redis://127.0.0.1:6379");
      expect(vars.get("STORAGE_TYPE")).toBe("local");
    }
    for (const one of [...spec.containers, ...(spec.initContainers ?? [])]) {
      for (const [key] of [...one.env, ...one.secretEnv]) expect(FORBIDDEN.test(key)).toBe(false);
    }
    expect(commonEnv().map(([key]) => key)).not.toContain("APP_SECRET");
  });

  test("its secrets travel only in the Secret, never in the spec or the Deployment", () => {
    const spec = service(given(CA));
    const json = ServiceSpec.toJson(spec);
    const manifest = JSON.stringify(deployment(spec, ServiceSpec.fingerprint(spec), "omz"));
    for (const text of SECRETS) {
      expect(json.includes(text)).toBe(false);
      expect(manifest.includes(text)).toBe(false);
    }
    const keys = spec.containers[0]?.secretEnv.map(([key]) => key);
    expect(keys).toEqual(["PG_DATABASE_URL", "APP_SECRET", "ENCRYPTION_KEY", "OMZ_DATABASE_CA"]);
    const sealed = JSON.stringify(k3sSecret(spec, "omz"));
    expect(sealed.includes(Buffer.from(APP, "utf8").toString("base64"))).toBe(true);
  });

  test("is reached only inside the cluster: a ClusterIP Service on 3000, no host name, host port or alias", () => {
    const spec = service(given());
    expect(spec.ports).toEqual([{ name: "http", port: PORT }]);
    expect(spec.hostname).toBeUndefined();
    expect(spec.hostAliases).toEqual([]);
    for (const one of [...spec.containers, ...(spec.initContainers ?? [])]) expect(one.hostPorts).toEqual([]);
    const front = k3sService(spec, "omz", "cluster_ip") as { spec: { type: string; ports: { port: number }[] } };
    expect(front.spec.type).toBe("ClusterIP");
    expect(front.spec.ports.map((one) => one.port)).toEqual([PORT]);
    expect(JSON.stringify(deployment(spec, "f", "omz"))).not.toContain("hostPort");
  });

  test("an update to the pod starts the new Twenty beside the old one, which drains before it stops", () => {
    const spec = service(given());
    expect(spec.rollout).toBe("surge");
    expect(spec.containers.find((one) => one.name === "twenty")?.drainSeconds).toBe(DRAIN_SECONDS);
    expect(DRAIN_SECONDS).toBeGreaterThanOrEqual(5);
    expect(shape().rollout).toBe("surge");
  });

  test("keeps Twenty's files on its own volume in both processes", () => {
    const spec = service({ ...given(), storage_class: "fast", size_gib: 20 });
    expect(spec.volumes).toEqual([{ name: DATA_VOLUME, sizeGib: 20, storageClass: "fast" }]);
    for (const one of spec.containers) expect(one.mounts).toEqual([{ volume: DATA_VOLUME, path: STORAGE_PATH }]);
  });

  test("shape names the same pod as the full spec, for stop and remove", () => {
    const full = service(given());
    const bare = shape();
    expect(bare.name).toBe(SERVICE);
    expect(bare.name).toBe(full.name);
    expect(bare.containers.map((one) => one.name)).toEqual(full.containers.map((one) => one.name));
    expect(bare.containers.every((one) => one.secretEnv.length === 0)).toBe(true);
  });
});

describe("databaseAccess", () => {
  const db = { name: "omz_crm", role: "omz_svc_crm_abc123", password: "pw" };
  const server = new URL("postgres://omz:server-pw@10.0.0.5:5432/omz?sslmode=prefer");

  test("plain: sslmode=disable in the string", () => {
    const got = databaseAccess(db, server, { kind: "off" });
    expect(got?.url.expose()).toBe("postgres://omz_svc_crm_abc123:pw@10.0.0.5:5432/omz_crm?sslmode=disable");
    expect(got?.env).toEqual([]);
    expect(got?.ca).toBeNull();
  });

  test("encrypted without checks: psql through PGSSLMODE, node-postgres through Twenty's own switch", () => {
    const got = databaseAccess(db, server, { kind: "no_verify" });
    expect(got?.url.expose()).toBe("postgres://omz_svc_crm_abc123:pw@10.0.0.5:5432/omz_crm");
    expect(got?.env).toEqual([
      ["PGSSLMODE", "require"],
      ["PG_SSL_ALLOW_SELF_SIGNED", "true"],
    ]);
  });

  test("checked against a certificate: the mode and the file in the string, the certificate as a secret", () => {
    const got = databaseAccess(db, server, { kind: "verify", ca: CA, host: true });
    expect(got?.url.expose()).toBe(`postgres://omz_svc_crm_abc123:pw@10.0.0.5:5432/omz_crm?sslmode=verify-full&sslrootcert=${encodeURIComponent(CA_FILE)}`);
    expect(got?.ca?.expose()).toBe(CA);
  });

  test("checked against the system's roots: psql reads them through PGSSLROOTCERT", () => {
    const got = databaseAccess(db, server, { kind: "verify", ca: null, host: false });
    expect(got?.url.expose()).toBe("postgres://omz_svc_crm_abc123:pw@10.0.0.5:5432/omz_crm?sslmode=verify-ca");
    expect(got?.env).toEqual([["PGSSLROOTCERT", "system"]]);
  });
});

function at(phase: InstallState["phase"], upstream: string | null = "10.43.0.9:3000"): InstallState {
  return { ...stateDefault(), phase, upstream };
}

describe("crmState", () => {
  test("off until installed, installing until the bootstrap ends, unreachable when it failed or does not answer", () => {
    expect(crmState(at("absent"), true)).toBe("off");
    expect(crmState(at("installing"), true)).toBe("installing");
    expect(crmState(at("failed"), true)).toBe("unreachable");
    expect(crmState(at("installed"), true)).toBe("ready");
    expect(crmState(at("installed"), false)).toBe("unreachable");
    expect(crmState(at("installed", null), true)).toBe("unreachable");
  });
});

// ---- the install, end to end on a stand-in engine and runtime ----

const ADMIN_ID = "01a2911e-2000-7000-8000-0000000000c1";
const MEMBER_ID = "01a2911e-2000-7000-8000-0000000000c2";

const byHeader: Authenticator = (_state, headers) => {
  const who = headers.get("x-as");
  if (who === "admin") return Promise.resolve(Actor.user({ id: ADMIN_ID, email: "ada@example.com", roles: ["crm:read", "crm:write", "crm:admin"] }));
  if (who === "member") return Promise.resolve(Actor.user({ id: MEMBER_ID, email: "ben@example.com", roles: ["crm:read", "crm:write"] }));
  return Promise.resolve(Actor.anonymous());
};

function crmSpec(): ModuleSpec {
  return { id: "crm", name: "CRM", defaultEnabled: true, migrations: null, routes: adminRoutes, openapi: emptyOpenApi };
}

// The install keeps its state in settings, its keys in the services secrets (sealed with the server key, itself
// a setting) and one audit entry per admin action.
// The database is not what these tests test. A fresh one costs a CREATE and a DROP DATABASE, each a cluster
// checkpoint that can outlast the hook timeout on a busy server. So the stores are in-memory stand-ins here
// (`stand-in.ts`), and any other SQL fails the test.
describe("the install", () => {
  let state: AppState;
  let twenty: FakeTwenty;
  let addr: string;
  let world: StandIn;
  let served: StandIn["served"];
  let removed: string[];
  let audited: [string, string][];
  let kept: Map<string, unknown>;

  beforeAll(() => {
    state = testState([servicesSpec(), crmSpec()], { authenticator: byHeader });
    state.setMode("ready");
    twenty = new FakeTwenty();
    addr = twenty.start();
    world = new StandIn(state, () => addr);
    ({ served, removed, audited, kept } = world);
    world.attach();
  });

  afterAll(async () => {
    world.detach();
    setCrmProvider({ state: () => Promise.resolve("off"), engine: () => Promise.resolve(null) });
    await twenty.stop();
  });

  async function ask(as: string | null, path: string, body?: unknown): Promise<{ status: number; json: { state?: string; error?: { code?: string } } }> {
    const headers: Record<string, string> = as === null ? {} : { "x-as": as };
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await moduleApp(state).request(`/api/v1/crm/admin/${path}`, { method: "POST", headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, json: (await res.json()) as { state?: string } };
  }

  async function settled(): Promise<InstallState> {
    for (;;) {
      const now = await load(state);
      if (now.phase !== "installing") return now;
      await Bun.sleep(10);
    }
  }

  test("nothing runs and nothing is pulled before an admin installs it", async () => {
    setCrmProvider(provider(state));
    expect(await crmProvider().state()).toBe("off");
    expect(await crmProvider().engine()).toBeNull();
    await tick(state);
    expect(served).toEqual([]);
    expect(engines.provisionDatabase).not.toHaveBeenCalled();
    expect(await storedSecret(state, "crm", API_KEY)).toBeNull();
  });

  test("install and remove need crm:admin", async () => {
    expect((await ask("member", "install")).status).toBe(403);
    expect((await ask("member", "remove")).status).toBe(403);
    expect((await ask(null, "install")).status).toBe(401);
    expect(served).toEqual([]);
  });

  test("an admin's install starts the pod, bootstraps Twenty and keeps the key on the server only", async () => {
    const answer = await ask("admin", "install");
    expect(answer.status).toBe(200);
    expect(answer.json).toEqual({ state: "installing" });
    const done = await settled();
    expect(done.phase).toBe("installed");
    expect(done.upstream).toBe(addr);
    expect(done.image).toBe(images.TWENTY);
    expect(served.length).toBe(1);
    expect(served[0]?.policy).toBe(Policy.IfChanged);
    const key = await storedSecret(state, "crm", API_KEY);
    expect(key === null ? false : twenty.tokens.has(key)).toBe(true);
    expect(await storedSecret(state, "crm", ADMIN_EMAIL)).toBe("crm@omz.invalid");
    expect((await storedSecret(state, "crm", ADMIN_PASSWORD))?.length).toBe(48);
    expect(await crmProvider().state()).toBe("ready");
    const engine = await crmProvider().engine();
    expect(engine).toBeInstanceOf(TwentyEngine);
    // Neither the audit log nor the settings hold the key.
    expect(audited.filter(([action]) => action.startsWith("crm."))).toEqual([["crm.admin_install", "crm"]]);
    const stored = JSON.stringify([...kept]);
    expect(key !== null && stored.includes(key)).toBe(false);
  });

  test("an installed engine is kept running on every pass, and its key is kept while it works", async () => {
    const keys = twenty.tokens.size;
    await tick(state);
    expect(served.length).toBe(2);
    expect(twenty.tokens.size).toBe(keys);
  });

  test("the install gave companies and opportunities their owner field, and a pass makes none again", async () => {
    expect(twenty.made.map((field) => [field.object, field.name, field.type])).toEqual([
      ["company", OWNER_FIELD, "UUID"],
      ["opportunity", OWNER_FIELD, "UUID"],
    ]);
    const key = await storedSecret(state, "crm", API_KEY);
    expect(twenty.calls.filter((call) => call.op === "createOneField").every((call) => call.token === key)).toBe(true);
    const before = twenty.ops().length;
    await tick(state);
    expect(twenty.ops().slice(before).filter((op) => !op.startsWith("GET "))).toEqual(["objects"]);
    expect(twenty.made).toHaveLength(2);
  });

  test("an engine installed before owners existed gets the owner field on its next pass, without a new key", async () => {
    // As an engine installed by an earlier OMZ: a working key, no owner field.
    for (const object of ["company", "opportunity"]) twenty.objects.get(object)?.fields.delete(OWNER_FIELD);
    const keys = twenty.tokens.size;
    await tick(state);
    expect(twenty.hasField("company", OWNER_FIELD) && twenty.hasField("opportunity", OWNER_FIELD)).toBe(true);
    expect(twenty.made.slice(2).map((field) => field.object)).toEqual(["company", "opportunity"]);
    expect(twenty.tokens.size).toBe(keys);
    expect(await currentState(state)).toBe("ready");
  });

  test("the engine reads unreachable when it stops answering, once the kept health check is a few seconds old", async () => {
    const until = async (want: CrmState): Promise<void> => {
      for (let i = 0; i < 500 && (await currentState(state)) !== want; i += 1) await Bun.sleep(2);
      expect(await currentState(state)).toBe(want);
    };
    expect(await currentState(state)).toBe("ready");
    twenty.healthy = false;
    expect(await currentState(state)).toBe("ready");
    let now = Date.now() + KEEP_MS;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    try {
      // An older check answers at once, while a new one runs.
      expect(await currentState(state)).toBe("ready");
      await until("unreachable");
      twenty.healthy = true;
      now += KEEP_MS;
      expect(await currentState(state)).toBe("unreachable");
      await until("ready");
    } finally {
      clock.mockRestore();
    }
  });

  test("remove takes the pod away and keeps the database and the secrets", async () => {
    const key = await storedSecret(state, "crm", API_KEY);
    const answer = await ask("admin", "remove");
    expect(answer).toEqual({ status: 200, json: { state: "off" } });
    expect(removed).toEqual(["omz-crm"]);
    expect(await storedSecret(state, "crm", API_KEY)).toBe(key);
    expect(await currentEngine(state)).toBeNull();
    expect(audited.filter(([action]) => action.startsWith("crm.")).map(([action]) => action)).toEqual(["crm.admin_install", "crm.admin_remove"]);
  });

  test("a new install finds the kept key working and makes no new workspace or key", async () => {
    const before = twenty.ops().length;
    const keys = twenty.tokens.size;
    expect((await ask("admin", "install")).json).toEqual({ state: "installing" });
    expect((await settled()).phase).toBe("installed");
    expect(twenty.tokens.size).toBe(keys);
    // Reads only: the REST lists and the owner field check, which finds the fields there.
    expect(twenty.ops().slice(before).filter((op) => !op.startsWith("GET ") && op !== "objects")).toEqual([]);
  });

  test("an install whose bootstrap fails reads unreachable and keeps the error", async () => {
    twenty.tokens.clear();
    twenty.failOn = "signIn";
    expect((await ask("admin", "install")).status).toBe(200);
    const done = await settled();
    expect(done.phase).toBe("failed");
    expect(done.error).toContain("the sign-in");
    expect(await currentState(state)).toBe("unreachable");
    expect(await currentEngine(state)).toBeNull();
    twenty.failOn = null;
  });

  test("installing again after a failed install reaches ready with a working key", async () => {
    expect((await load(state)).phase).toBe("failed");
    expect((await ask("admin", "install")).json).toEqual({ state: "installing" });
    const done = await settled();
    expect(done.phase).toBe("installed");
    expect(done.error).toBeNull();
    expect(await currentState(state)).toBe("ready");
    const key = await storedSecret(state, "crm", API_KEY);
    expect(key === null ? false : twenty.tokens.has(key)).toBe(true);
  });

  test("a failed install is tried again by a pass once its wait is over, without an admin", async () => {
    twenty.tokens.clear();
    twenty.failOn = "signIn";
    await ask("admin", "install");
    const failed = await settled();
    expect(failed.phase).toBe("failed");
    twenty.failOn = null;
    const serves = served.length;
    await tick(state);
    expect(served.length).toBe(serves);
    expect((await load(state)).phase).toBe("failed");
    const clock = spyOn(Date, "now").mockReturnValue(Date.parse(failed.retry_at ?? "") + 1);
    try {
      await tick(state);
    } finally {
      clock.mockRestore();
    }
    const done = await settled();
    expect(done.phase).toBe("installed");
    expect(served.length).toBe(serves + 1);
    expect(await currentState(state)).toBe("ready");
  });
  test("purge needs crm:admin and the word crm, and changes nothing otherwise", async () => {
    expect((await load(state)).phase).toBe("installed");
    expect((await ask(null, "purge", { confirm: "crm" })).status).toBe(401);
    expect((await ask("member", "purge", { confirm: "crm" })).status).toBe(403);
    expect((await ask("admin", "purge")).status).toBe(415);
    expect((await ask("admin", "purge", {})).status).toBe(422);
    expect((await ask("admin", "purge", { confirm: "crm", also: true })).status).toBe(422);
    expect(await ask("admin", "purge", { confirm: "drive" })).toMatchObject({ status: 400, json: { error: { code: "crm_confirm" } } });
    expect(await ask("admin", "purge", { confirm: "CRM" })).toMatchObject({ status: 400, json: { error: { code: "crm_confirm" } } });
    expect(world.removedVolumes).toEqual([]);
    expect(world.dropped).toEqual([]);
    expect((await load(state)).phase).toBe("installed");
    expect(audited.filter(([action]) => action === "crm.admin_purge")).toEqual([]);
  });

  test("an admin's purge deletes the engine, its volume, database and secrets, and answers off", async () => {
    expect(await ask("admin", "purge", { confirm: "crm" })).toEqual({ status: 200, json: { state: "off" } });
    expect(world.removedVolumes).toEqual([[DATA_VOLUME]]);
    expect(world.dropped).toEqual(["crm"]);
    expect(world.secrets()).toEqual([]);
    expect(await load(state)).toEqual(stateDefault());
    expect(await crmProvider().state()).toBe("off");
    expect(await currentEngine(state)).toBeNull();
    expect(audited.at(-1)).toEqual(["crm.admin_purge", "crm"]);
    // A purge of a CRM that is gone finds nothing left and still answers off.
    expect(await ask("admin", "purge", { confirm: "crm" })).toEqual({ status: 200, json: { state: "off" } });
  });
});
