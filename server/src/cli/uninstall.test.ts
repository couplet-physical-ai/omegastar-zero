import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import postgres from "postgres";

import { TempDb } from "../core/testing.ts";
import { roleName } from "../modules/services/database.ts";
import {
  carryOut,
  databasePlan,
  type DatabasePlan,
  describe as describePlan,
  dropDatabase,
  type Machine,
  makePlan,
  run,
  SERVER_SCHEMAS,
  SYSTEM,
} from "./uninstall.ts";

const DIR = mkdtempSync(join(tmpdir(), "omz-uninstall-"));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

/// A server config naming a database, a data directory and a namespace.
function config(): string {
  const path = join(DIR, `server-${crypto.randomUUID()}.toml`);
  writeFileSync(
    path,
    'database_url = "postgres://omz@db.invalid/omz"\ndata_dir = "/var/lib/omegastar-zero"\n[runtime]\nnamespace = "work"\n',
  );
  return path;
}

const DB_PLAN: DatabasePlan = { name: "omz", databases: ["omz_tasks"], schemas: ["notes", "omz"], roles: ["omz_svc_notes_abc123"] };

/// What K3s answers to one command, or nothing to answer as an install with its namespace does.
type Answer = (line: string) => { code: number; out: string } | undefined;

/// K3s refusing the namespace check, as with a config file it may not read.
const DENIED: Answer = (line) =>
  line.includes("get namespace") ? { code: 1, out: "error: open /etc/rancher/k3s/k3s.yaml: permission denied" } : undefined;
/// K3s refusing to list the volumes after the namespace went.
const NO_VOLUMES: Answer = (line) =>
  line.includes("get pv ") ? { code: 1, out: "\nThe connection to the server was refused\n" } : undefined;
/// K3s refusing to list the namespace's claims, without a word.
const NO_CLAIMS: Answer = (line) => (line.includes("get pvc") ? { code: 1, out: "" } : undefined);

/// A machine with an install on it: what exists, and a record of every command and removal.
function machine(change: Partial<Machine> & { fail?: string; answer?: Answer } = {}): Machine & { did: string[] } {
  const did: string[] = [];
  const present = new Set([
    "/etc/systemd/system/omegastar-zero.service",
    "/etc/systemd/system/omegastar-zero.service.d",
    "/etc/systemd/system/omz-svc-notes.service",
    "/usr/local/bin/omzero",
    "/usr/local/lib/omegastar-zero",
    "/usr/local/lib/omz-services",
    "/etc/omegastar-zero",
    "/var/lib/omegastar-zero",
    "/var/lib/private/omz-svc-notes",
    "/etc/rancher/k3s/config.yaml.d/50-omegastar-zero.yaml",
  ]);
  const fake: Machine & { did: string[] } = {
    did,
    root: () => true,
    exists: (path) => present.has(path),
    list: (dir) =>
      ({
        "/etc/systemd/system": ["omegastar-zero.service", "omz-svc-notes.service", "omz-svc-notes.service.wants", "other.service"],
        "/var/lib/private": ["omz-svc-notes", "systemd"],
      })[dir] ?? [],
    files: (dir) => (dir === "/var/lib/omegastar-zero/backups" ? 3 : 0),
    remove: (path) => {
      did.push(`rm ${path}`);
    },
    run: (program, args) => {
      const line = `${program} ${args.join(" ")}`;
      const answer = change.answer?.(line);
      if (answer !== undefined) return Promise.resolve(answer);
      if (line.includes(" get ") || line.startsWith("k3s kubectl get")) {
        if (line.includes("get namespace")) return Promise.resolve({ code: 0, out: "namespace/work" });
        if (line.includes("get pvc")) return Promise.resolve({ code: 0, out: "omz-zulip-data\nomz-vault-data\n" });
        if (line.includes("get pods")) return Promise.resolve({ code: 0, out: "img/zulip:1\nimg/vault:2\nimg/zulip:1\n" });
        if (line.includes("get pv")) return Promise.resolve({ code: 0, out: "other\n" });
      }
      did.push(line);
      if (change.fail !== undefined && line.includes(change.fail)) return Promise.resolve({ code: 1, out: "it broke" });
      return Promise.resolve({ code: 0, out: "" });
    },
    has: () => true,
    ...change,
  };
  return fake;
}

describe("omzero uninstall", () => {
  test("the plan names every unit, module, namespace, volume, image, database object and folder of the install", async () => {
    const plan = await makePlan({ yes: false, keepDatabase: false, k3s: false, config: config() }, machine(), () =>
      Promise.resolve(DB_PLAN),
    );
    expect(plan).toEqual({
      units: ["omegastar-zero.service", "omegastar-zero-update.service", "omz-svc-notes.service"],
      paths: [
        "/etc/systemd/system/omegastar-zero.service",
        "/etc/systemd/system/omegastar-zero.service.d",
        "/etc/systemd/system/omz-svc-notes.service",
        "/usr/local/bin/omzero",
        "/usr/local/lib/omegastar-zero",
        "/usr/local/lib/omz-services",
        "/etc/rancher/k3s/config.yaml.d/50-omegastar-zero.yaml",
        "/etc/omegastar-zero",
        "/var/lib/omegastar-zero",
        "/var/lib/private/omz-svc-notes",
      ],
      namespace: "work",
      k3sError: undefined,
      listError: undefined,
      volumes: ["omz-zulip-data", "omz-vault-data"],
      images: ["img/vault:2", "img/zulip:1"],
      database: DB_PLAN,
      databaseNote: undefined,
      backups: [{ dir: "/var/lib/omegastar-zero/backups", files: 3 }],
      k3sUninstall: undefined,
    });
  });

  test("without --yes, or not as root, nothing is stopped or removed", async () => {
    for (const [given, root] of [
      [{ yes: false }, true],
      [{ yes: true }, false],
    ] as const) {
      const box = machine({ root: () => root });
      const code = await run({ keepDatabase: true, k3s: false, config: config(), ...given }, box);
      expect([code, box.did]).toEqual([1, []]);
    }
  });

  test("the server stops first, then K3s, the database and the files go, in that order", async () => {
    const box = machine();
    const plan = await makePlan({ yes: true, keepDatabase: false, k3s: false, config: config() }, box, () =>
      Promise.resolve(DB_PLAN),
    );
    const dropped: DatabasePlan[] = [];
    const failed = await carryOut(plan, "postgres://omz@db.invalid/omz", box, (_url, what) => {
      dropped.push(what);
      box.did.push("drop database objects");
      return Promise.resolve([]);
    });
    expect(failed).toEqual([]);
    expect(dropped).toEqual([DB_PLAN]);
    expect(box.did).toEqual([
      "systemctl disable --now omegastar-zero.service",
      "systemctl disable --now omz-svc-notes.service",
      "k3s kubectl delete namespace work --wait=true --timeout=300s",
      "k3s crictl rmi img/vault:2",
      "k3s crictl rmi img/zulip:1",
      "drop database objects",
      ...plan.paths.map((path) => `rm ${path}`),
      "systemctl daemon-reload",
    ]);
  });

  test("a step that fails is reported and the steps after it still run", async () => {
    const box = machine({ fail: "delete namespace" });
    const plan = await makePlan({ yes: true, keepDatabase: true, k3s: false, config: config() }, box);
    const failed = await carryOut(plan, undefined, box);
    expect(failed.length).toBe(1);
    expect(failed[0]).toContain("work");
    expect(box.did.filter((line) => line.startsWith("rm ")).length).toBe(plan.paths.length);
    expect(box.did.at(-1)).toBe("systemctl daemon-reload");
  });

  test("a K3s that cannot be asked about the namespace stops the uninstall before anything is removed", async () => {
    const box = machine({ answer: DENIED });
    const plan = await makePlan({ yes: true, keepDatabase: true, k3s: false, config: config() }, box);
    expect([plan.namespace, plan.k3sError, plan.volumes, plan.images]).toEqual([
      undefined,
      { namespace: "work", why: "error: open /etc/rancher/k3s/k3s.yaml: permission denied" },
      [],
      [],
    ]);
    expect(describePlan(plan)).toContain(
      "K3s namespace work: cannot be checked (error: open /etc/rancher/k3s/k3s.yaml: permission denied), so it stays as it is",
    );
    expect(await carryOut(plan, undefined, machine({ answer: DENIED }))).toContain(
      "K3s namespace work: cannot be checked: error: open /etc/rancher/k3s/k3s.yaml: permission denied; check `sudo k3s kubectl get ns` and run the uninstall again",
    );
    for (const yes of [true, false]) {
      const stopped = machine({ answer: DENIED });
      const write = process.stderr.write.bind(process.stderr);
      const said: string[] = [];
      process.stderr.write = (chunk: string | Uint8Array): boolean => said.push(String(chunk)) > 0;
      try {
        expect(await run({ yes, keepDatabase: true, k3s: true, config: config() }, stopped)).toBe(1);
      } finally {
        process.stderr.write = write;
      }
      expect(stopped.did).toEqual([]);
      expect(said).toEqual([
        "error: K3s does not answer (error: open /etc/rancher/k3s/k3s.yaml: permission denied), so nothing was removed: check `sudo k3s kubectl get ns`, then run `sudo omzero uninstall --yes` again\n",
      ]);
    }
  });

  test("a namespace K3s says is not there is left out, and the uninstall is clean", async () => {
    for (const out of ["", "Warning: something else"]) {
      const absent: Answer = (line) =>
        line.includes("get namespace") ? { code: 0, out } : line.includes(" get ") ? { code: 1, out: "asked" } : undefined;
      const box = machine({ answer: absent });
      const plan = await makePlan({ yes: true, keepDatabase: true, k3s: false, config: config() }, box);
      expect([plan.namespace, plan.k3sError, plan.listError, plan.volumes, plan.images]).toEqual([
        undefined,
        undefined,
        undefined,
        [],
        [],
      ]);
      expect(describePlan(plan).some((line) => line.includes("K3s namespace"))).toBe(false);
      expect(await carryOut(plan, undefined, box)).toEqual([]);
      expect(box.did.some((line) => line.startsWith("k3s"))).toBe(false);
      const code = await run({ yes: true, keepDatabase: true, k3s: false, config: config() }, machine({ answer: absent }));
      expect(code).toBe(0);
    }
  });

  test("the namespace is asked for without failing when it is missing, and deleted when it is there", async () => {
    const asked: string[] = [];
    const box = machine({
      answer: (line) => {
        if (line.includes("get namespace")) asked.push(line);
        return undefined;
      },
    });
    const plan = await makePlan({ yes: true, keepDatabase: true, k3s: false, config: config() }, box);
    expect(asked).toEqual(["k3s kubectl get namespace work --ignore-not-found -o name"]);
    expect(describePlan(plan)).toContain("K3s namespace work, with its services");
    expect(await carryOut(plan, undefined, box)).toEqual([]);
    expect(box.did).toContain("k3s kubectl delete namespace work --wait=true --timeout=300s");
    expect(await run({ yes: true, keepDatabase: true, k3s: false, config: config() }, machine())).toBe(0);
  });

  test("volumes K3s cannot list are a failure, never none left", async () => {
    const box = machine({ answer: NO_VOLUMES });
    const plan = await makePlan({ yes: true, keepDatabase: true, k3s: false, config: config() }, box);
    expect(await carryOut(plan, undefined, box)).toEqual([
      "volumes of namespace work cannot be checked: The connection to the server was refused; check `sudo k3s kubectl get pv`",
    ]);
    expect(box.did).toContain("k3s kubectl delete namespace work --wait=true --timeout=300s");
    expect(await run({ yes: true, keepDatabase: true, k3s: false, config: config() }, machine({ answer: NO_VOLUMES }))).toBe(1);

    const listed = await makePlan({ yes: true, keepDatabase: true, k3s: false, config: config() }, machine({ answer: NO_CLAIMS }));
    expect([listed.namespace, listed.listError, listed.volumes]).toEqual(["work", "exit 1", []]);
    expect(describePlan(listed)).toContain("  its volumes and images cannot be listed (exit 1)");
    expect(await carryOut(listed, undefined, machine({ answer: NO_CLAIMS }))).toEqual([
      "K3s namespace work: its volumes and images cannot be listed: exit 1; check `sudo k3s kubectl get pv` and `sudo k3s crictl images`",
    ]);
  });

  test("commands get the caller's environment, KUBECONFIG included", async () => {
    const before = process.env["KUBECONFIG"];
    process.env["KUBECONFIG"] = "/root/nope";
    try {
      expect(await SYSTEM.run("printenv", ["KUBECONFIG"], 10)).toEqual({ code: 0, out: "/root/nope" });
    } finally {
      if (before === undefined) delete process.env["KUBECONFIG"];
      else process.env["KUBECONFIG"] = before;
    }
  });

  test("a K3s that stays is told it gets its Traefik back at its next restart", async () => {
    const said: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: string | Uint8Array): boolean => said.push(String(chunk)) > 0;
    try {
      expect(await run({ yes: true, keepDatabase: true, k3s: false, config: config() }, machine())).toBe(0);
    } finally {
      process.stdout.write = write;
    }
    expect(said).toContain("K3s turns its Traefik and service load balancer back on at its next restart.\n");
  });

  test("--keep-database leaves the database alone", async () => {
    let read = 0;
    const plan = await makePlan({ yes: true, keepDatabase: true, k3s: false, config: config() }, machine(), () => {
      read += 1;
      return Promise.resolve(DB_PLAN);
    });
    expect([plan.database, read]).toEqual([undefined, 0]);
  });

  test("--k3s also runs K3s's own uninstall script, last", async () => {
    const box = machine();
    const exists = box.exists;
    box.exists = (path) => path === "/usr/local/bin/k3s-uninstall.sh" || exists(path);
    const plan = await makePlan({ yes: true, keepDatabase: true, k3s: true, config: config() }, box);
    await carryOut(plan, undefined, box);
    expect(box.did.at(-1)).toBe("/usr/local/bin/k3s-uninstall.sh ");
  });

  test("the database loses what the server made in it, and keeps the rest", async () => {
    const db = await TempDb.create();
    if (db === null) return;
    const sql = postgres(db.url, { max: 1, onnotice: () => undefined });
    const engine = `${db.name}_tasks`;
    const own = roleName("notes", db.name);
    const engineRole = roleName("tasks", db.name);
    try {
      for (const schema of SERVER_SCHEMAS) await sql.unsafe(`CREATE SCHEMA ${schema}`);
      await sql.unsafe("CREATE TABLE omz.services_modules (id text PRIMARY KEY, db_role text)");
      await sql.unsafe("CREATE TABLE omz.services_secrets (module text, name text, value bytea)");
      await sql.unsafe("CREATE TABLE public.kept (id int)");
      await sql.unsafe(`CREATE ROLE ${own} LOGIN`);
      await sql.unsafe(`GRANT ${own} TO CURRENT_USER`);
      await sql.unsafe(`CREATE SCHEMA notes AUTHORIZATION ${own}`);
      await sql.unsafe(`DO $$ BEGIN EXECUTE format('GRANT CONNECT ON DATABASE %I TO ${own}', current_database()); END $$`);
      await sql.unsafe(`CREATE ROLE ${engineRole} LOGIN`);
      await sql.unsafe(`GRANT ${engineRole} TO CURRENT_USER`);
      await sql.unsafe(`CREATE DATABASE "${engine}" OWNER ${engineRole}`);
      await sql`INSERT INTO omz.services_modules VALUES ('notes', ${own}), ('public', NULL)`;
      await sql`INSERT INTO omz.services_secrets VALUES ('tasks', 'DATABASE_PASSWORD', '\\x00')`;

      const plan = await databasePlan(db.url);
      expect(plan).toEqual({
        name: db.name,
        databases: [engine],
        schemas: ["notes", ...SERVER_SCHEMAS],
        roles: [own, engineRole].toSorted(),
      });
      expect(await dropDatabase(db.url, plan)).toEqual([]);

      const left = await sql<{ n: string }[]>`
        SELECT (SELECT count(*) FROM pg_namespace WHERE nspname IN ('notes', 'omz', 'keycloak', 'vault', 'zulip'))
          + (SELECT count(*) FROM pg_database WHERE datname = ${engine})
          + (SELECT count(*) FROM pg_roles WHERE rolname IN (${own}, ${engineRole})) AS n`;
      expect(Number(left[0]?.n)).toBe(0);
      const kept = await sql<{ n: string }[]>`SELECT count(*) AS n FROM information_schema.tables WHERE table_name = 'kept'`;
      expect(Number(kept[0]?.n)).toBe(1);
    } finally {
      await sql.unsafe(`DROP DATABASE IF EXISTS "${engine}" WITH (FORCE)`).catch(() => undefined);
      for (const role of [own, engineRole]) {
        await sql.unsafe(`DROP OWNED BY ${role}`).catch(() => undefined);
        await sql.unsafe(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
      }
      await sql.end();
      await db.drop();
    }
  });
});
