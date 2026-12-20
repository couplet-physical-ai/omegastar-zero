// Stand-ins for other threads' modules that are not there yet; load it before the sign files.
import { MOCKED, realRuntime } from "./test-support.ts";

import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { Actor, type AppState, K3S_CONFIG, OmzError, Secret, settings, sortKeys } from "../../core/index.ts";
import { fixedAuthenticator, moduleApp, TempDb, testState } from "../../core/testing.ts";
import type { EngineTls, Inputs, State } from "./engine.ts";

const { images, K3s, ServiceSpec } = await import("../../lib/runtime/index.ts");
const { DRAIN_SECONDS, hasSmtp, PORT, prismaUrl, service, setSmtp, shape, SMTP_SETTING, START, stateBase, stateDefault, viewUrl } =
  await import("./engine.ts");

type Spec = ReturnType<typeof shape>;

function inputs(): Inputs {
  return {
    database_url: new Secret("postgres://r:pw@db:5432/omz_sign?sslmode=disable"),
    database_ca: null,
    nextauth_secret: new Secret("auth"),
    encryption_key: new Secret("key1"),
    encryption_secondary_key: new Secret("key2"),
    certificate: new Secret("<p12>"),
    passphrase: new Secret("<passphrase>"),
    public_url: "https://sign.example.com",
    hook_hosts: ["10.0.0.4"],
    smtp: null,
  };
}

function env(spec: Spec, key: string): string | null {
  const container = spec.containers[0];
  if (container === undefined) return null;
  const plain = container.env.find(([name]: [string, string]) => name === key);
  if (plain !== undefined) return plain[1];
  const hidden = container.secretEnv.find(([name]: [string, Secret]) => name === key);
  return hidden === undefined ? null : hidden[1].expose();
}

const MANIFEST_HEADER = `# What the server applies on K3s for Sign, in the namespace omz, rendered from the engine's service spec.
# The server applies it itself when an admin installs Sign; K3s pulls the image then. See docs/modules/sign.md.
# Values in angle brackets stand for the secrets the server makes, which it sends base64-encoded under \`data\`.
# After changing the spec or the image: OMZ_WRITE_MANIFESTS=1 bun test src/modules/sign/engine.test.ts (from server/)
`;

function readable(item: Record<string, unknown>): Record<string, unknown> {
  const data = item["data"];
  if (data !== null && typeof data === "object" && !Array.isArray(data)) {
    delete item["data"];
    item["stringData"] = Object.fromEntries(
      Object.entries(data as Record<string, string>).map(([key, value]) => [
        key,
        Buffer.from(value, "base64").toString("utf8"),
      ]),
    );
  }
  return item;
}

function renderedManifests(): string {
  const cluster = new K3s({
    program: "k3s",
    config: K3S_CONFIG,
    namespace: "omz",
    access: "cluster_ip",
    nodeAddress: "127.0.0.1",
    storageClass: undefined,
  });
  const spec = service({
    database_url: new Secret(
      "postgres://omz_svc_sign:<database-password>@db.example.com:5432/omz_sign?sslmode=require&sslaccept=accept_invalid_certs",
    ),
    database_ca: null,
    nextauth_secret: new Secret("<sign-auth-secret>"),
    encryption_key: new Secret("<sign-encryption-key>"),
    encryption_secondary_key: new Secret("<sign-encryption-secondary-key>"),
    certificate: new Secret("<signing-certificate-p12-base64>"),
    passphrase: new Secret("<signing-certificate-passphrase>"),
    public_url: "https://sign.example.com",
    hook_hosts: ["<daemon-address>"],
    smtp: null,
  });
  let text = MANIFEST_HEADER;
  for (const item of cluster.manifests(spec, ServiceSpec.fingerprint(spec))) {
    text += "---\n";
    text += JSON.stringify(sortKeys(readable(item as Record<string, unknown>)), null, 2);
    text += "\n";
  }
  return text;
}

function databaseUrl(): URL {
  return new URL("postgres://r:pw@db:5432/omz_sign?sslmode=prefer");
}

describe("engine", () => {
  test("the engine runs its own image unmodified with its secrets kept apart", () => {
    const spec = service(inputs());
    expect(spec.name).toBe("omz-sign");
    const container = spec.containers[0]!;
    expect([container.name, container.image]).toEqual(["sign", images.DOCUMENSO]);
    expect(container.args).toEqual(["sh", "-c", START]);
    expect(START.endsWith("exec sh start.sh")).toBe(true);
    expect(container.readiness).toEqual({ kind: "Http", port: PORT, path: "/api/health" });
    for (const [key, value] of [
      ["PORT", "8780"],
      ["NEXT_PUBLIC_WEBAPP_URL", "https://sign.example.com"],
      ["NEXT_PRIVATE_INTERNAL_WEBAPP_URL", "http://localhost:8780"],
      ["NEXT_PRIVATE_SIGNING_TRANSPORT", "local"],
      ["NEXT_PUBLIC_DISABLE_SIGNIN", "true"],
      ["DOCUMENSO_DISABLE_TELEMETRY", "true"],
      ["NEXT_PRIVATE_WEBHOOK_SSRF_BYPASS_HOSTS", "10.0.0.4"],
      ["NEXT_PRIVATE_DATABASE_URL", "postgres://r:pw@db:5432/omz_sign?sslmode=disable"],
      ["NEXT_PRIVATE_SIGNING_LOCAL_FILE_CONTENTS", "<p12>"],
      ["NEXT_PRIVATE_SIGNING_PASSPHRASE", "<passphrase>"],
    ] as const) {
      expect([key, env(spec, key)]).toEqual([key, value]);
    }
    for (const secret of ["NEXT_PRIVATE_DATABASE_URL", "NEXTAUTH_SECRET", "NEXT_PRIVATE_SIGNING_PASSPHRASE"]) {
      expect(container.env.every(([key]: [string, string]) => key !== secret)).toBe(true);
    }
    expect(env(spec, "NEXT_PRIVATE_SMTP_HOST")).toBeNull();
    expect(env(spec, "DATABASE_CA")).toBeNull();
    // The engine keeps everything in its database.
    expect(spec.volumes).toEqual([]);
    const bare = shape();
    expect(bare.containers[0]!.secretEnv.length).toBe(0);
    // A new certificate, SMTP server or image never takes Sign away: surge rollout plus a drain.
    expect(bare.rollout).toBe("surge");
    expect(bare.containers[0]!.drainSeconds).toBe(DRAIN_SECONDS);
    // Neither is in the fingerprint: v0.2.5's engine keeps running through an update, and only its strategy changes.
    const plain = service(inputs());
    plain.rollout = undefined;
    plain.containers[0]!.drainSeconds = undefined;
    expect(ServiceSpec.fingerprint(spec)).toBe(ServiceSpec.fingerprint(plain));
    expect(bare.name).toBe(spec.name);
  });

  test("smtp reaches the engine when an admin gave one", () => {
    const spec = service({
      ...inputs(),
      smtp: [
        {
          host: "smtp.example.com",
          port: 587,
          username: "mailer",
          password: null,
          secure: false,
          from_address: "sign@example.com",
          from_name: null,
        },
        new Secret("pw"),
      ],
      database_ca: new Secret("PEM"),
    });
    expect(env(spec, "NEXT_PRIVATE_SMTP_HOST")).toBe("smtp.example.com");
    expect(env(spec, "NEXT_PRIVATE_SMTP_PORT")).toBe("587");
    expect(env(spec, "NEXT_PRIVATE_SMTP_USERNAME")).toBe("mailer");
    expect(env(spec, "NEXT_PRIVATE_SMTP_PASSWORD")).toBe("pw");
    expect(env(spec, "NEXT_PRIVATE_SMTP_FROM_NAME")).toBe("Sign");
    expect(env(spec, "DATABASE_CA")).toBe("PEM");
    expect(START).toContain("/tmp/omz-sign-database-ca.pem");
  });

  test("prisma gets the server's tls in its own words", () => {
    const query = (tls: EngineTls) => prismaUrl(databaseUrl(), tls).search.replace(/^\?/u, "");
    expect(query({ kind: "off" })).toBe("sslmode=disable");
    expect(query({ kind: "no_verify" })).toBe("sslmode=require&sslaccept=accept_invalid_certs");
    expect(query({ kind: "verify", ca: null, host: true })).toBe("sslmode=require&sslaccept=strict");
    expect(query({ kind: "verify", ca: "PEM", host: false })).toBe(
      "sslmode=require&sslcert=%2Ftmp%2Fomz-sign-database-ca.pem&sslaccept=strict",
    );
    expect(prismaUrl(databaseUrl(), { kind: "off" }).href).toBe("postgres://r:pw@db:5432/omz_sign?sslmode=disable");
  });

  test("recipients open the host or the dedicated port", () => {
    const entry = { service: "sign", prefix: "sign", upstream: "127.0.0.1:40001", port: 7448 };
    const address = "192.0.2.4";
    expect(viewUrl(entry, "example.com", address)).toBe("https://sign.example.com");
    expect(viewUrl(entry, null, address)).toBe("https://192.0.2.4:7448");
    expect(viewUrl(entry, null, "2001:db8::1")).toBe("https://[2001:db8::1]:7448");
    const state: State = { ...stateDefault(), upstream: "10.43.0.9:8780" };
    expect(stateBase(state)).toBe("http://10.43.0.9:8780");
    expect(stateBase(stateDefault())).toBeNull();
  });

  // `deploy/k3s/sign/sign.yaml` is what the server applies; JSON documents are YAML too.
  // It needs the real K3s rendering of lib/runtime, so it waits for that module where the checkout lacks it.
  test.skipIf(!realRuntime())("the manifests in deploy are what the server applies", () => {
    const path = join(import.meta.dir, "../../../../deploy/k3s/sign/sign.yaml");
    const rendered = renderedManifests();
    if (process.env["OMZ_WRITE_MANIFESTS"] !== undefined) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, rendered);
    }
    let checkedIn = "";
    try {
      checkedIn = readFileSync(path, "utf8");
    } catch {
      checkedIn = "";
    }
    expect(checkedIn === rendered, `${path} is out of date: OMZ_WRITE_MANIFESTS=1 bun test src/modules/sign/engine.test.ts`).toBe(true);
    expect(rendered).toContain(images.DOCUMENSO);
    // A change to the pod starts the new engine beside the old one, which stops only once the new one is ready.
    expect(rendered).toContain('"RollingUpdate"');
    expect(rendered).not.toContain('"Recreate"');
  });
});

async function smtpRows(sql: ReturnType<AppState["db"]>["sql"]): Promise<string[]> {
  const rows = await sql.unsafe("SELECT jsonb_typeof(value) AS kind FROM omz.settings WHERE key = $1", [
    SMTP_SETTING,
  ]);
  return rows.map((row) => String(row["kind"]));
}

describe("engine settings", () => {
  const SERVER = {
    host: "smtp.example.com",
    port: 587,
    username: null,
    secure: false,
    from_address: "sign@example.com",
    from_name: null,
  };

  // v0.2.5 stored JSON `null` here, then failed every read with a 500 `internal_error`.
  // Forgetting the server now removes the setting, so later reads return no SMTP.
  test("a forgotten SMTP server reads as no SMTP server", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const state = testState([]);
    await state.attachDb(await temp.connect());
    try {
      const sql = state.db().sql;
      expect(await hasSmtp(state)).toBe(false);
      await settings.set(sql, SMTP_SETTING, SERVER);
      expect(await hasSmtp(state)).toBe(true);
      if (MOCKED.has("../services/index.ts")) {
        await setSmtp(state, null);
      } else {
        // What `setSmtp(state, null)` does to the setting, without the services module's secret store.
        await sql.unsafe("DELETE FROM omz.settings WHERE key = $1", [SMTP_SETTING]);
      }
      expect(await smtpRows(sql)).toEqual([]);
      expect(await hasSmtp(state)).toBe(false);
      // Forgetting twice is fine.
      if (MOCKED.has("../services/index.ts")) await setSmtp(state, null);
      expect(await hasSmtp(state)).toBe(false);
    } finally {
      await state.db().close();
      await temp.drop();
    }
  });

  test("a JSON null that v0.2.5 left under sign.smtp reads as no SMTP server", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const state = testState([]);
    await state.attachDb(await temp.connect());
    try {
      const sql = state.db().sql;
      await settings.set(sql, SMTP_SETTING, null);
      expect(await smtpRows(sql)).toEqual(["null"]);
      expect(await hasSmtp(state)).toBe(false);
      // Only a stored null means "no SMTP": anything else that is not a server still fails as serde did.
      await settings.set(sql, SMTP_SETTING, "smtp.example.com");
      let failure: unknown = null;
      try {
        await hasSmtp(state);
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(OmzError);
      expect([(failure as OmzError).status(), (failure as OmzError).body().error.code]).toEqual([
        500,
        "internal_error",
      ]);
      // A new server replaces the null.
      await settings.set(sql, SMTP_SETTING, SERVER);
      expect(await hasSmtp(state)).toBe(true);
    } finally {
      await state.db().close();
      await temp.drop();
    }
  });

  // After an admin forgets the server, `info` reports no email and `reconfigure` still works.
  // This applies to a v0.2.5 null row and to forgetting the server through `reconfigure`.
  test("info and reconfigure work once the SMTP server is forgotten", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const { spec } = await import("./index.ts");
    const state = testState([spec()], { authenticator: fixedAuthenticator(Actor.localRoot()) });
    await state.attachDb(await temp.connect());
    try {
      const sql = state.db().sql;
      const installed: State = { ...stateDefault(), phase: "installed", enabled: false };
      await settings.set(sql, "sign.engine", installed);
      await settings.set(sql, SMTP_SETTING, null);
      const app = moduleApp(state);
      const post = (body: unknown) =>
        app.request("/api/v1/sign/admin/reconfigure", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });

      const shown = await app.request("/api/v1/sign/info");
      expect(shown.status).toBe(200);
      expect(((await shown.json()) as { email: boolean }).email).toBe(false);

      const again = await post({ smtp: null });
      expect(again.status).toBe(200);
      expect(((await again.json()) as { smtp: unknown }).smtp).toBeNull();

      if (MOCKED.has("../services/index.ts")) {
        await settings.set(sql, SMTP_SETTING, SERVER);
        const forgot = await post({ smtp: { host: "" } });
        expect(forgot.status).toBe(200);
        expect(((await forgot.json()) as { smtp: unknown }).smtp).toBeNull();
        expect(await smtpRows(sql)).toEqual([]);
        const after = await app.request("/api/v1/sign/info");
        expect(after.status).toBe(200);
        expect(((await after.json()) as { email: boolean }).email).toBe(false);
        expect((await post({ smtp: null })).status).toBe(200);
      }
    } finally {
      await state.db().close();
      await temp.drop();
    }
  });
});
