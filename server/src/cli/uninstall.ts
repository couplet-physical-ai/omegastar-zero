// `omzero uninstall`: removes the server and everything it made, from this machine and from its database.
// Without `--yes` it only lists what it would remove.
// It never stops part way: a step that fails is reported, and the steps after it still run.
// `--keep-database` leaves the database alone; `--k3s` also removes K3s when its uninstall script is there.

import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { Config, Db } from "../core/index.ts";
import { roleName } from "../modules/services/database.ts";
import { DATABASE_PASSWORD } from "../modules/services/engines.ts";

import type { UninstallArgs } from "./commands.ts";

/// What uninstall touches on the machine, so tests can stand in for it.
export interface Machine {
  root(): boolean;
  exists(path: string): boolean;
  /// The names in `dir`, or none when it cannot be read.
  list(dir: string): string[];
  /// How many files lie under `dir`, counting into subdirectories.
  files(dir: string): number;
  /// Removes `path` and everything under it.
  remove(path: string): void;
  /// Runs `program` with a bound of `seconds`; the exit code and output, never a throw.
  run(program: string, args: readonly string[], seconds: number): Promise<{ code: number; out: string }>;
  /// Whether `program` is on the PATH.
  has(program: string): boolean;
}

/// The database objects of one install.
export interface DatabasePlan {
  /// The database the server uses; it stays, only what the server made in it goes.
  name: string;
  /// The engines' own databases, `<database>_<module>`.
  databases: string[];
  /// Schemas, the server's and its modules'.
  schemas: string[];
  /// Login roles the server made for its modules.
  roles: string[];
}

export interface Plan {
  units: string[];
  paths: string[];
  namespace: string | undefined;
  /// The namespace K3s could not say is there, and why, when it could not.
  k3sError: { namespace: string; why: string } | undefined;
  /// Why K3s could not list the namespace's volumes and images, when it could not.
  listError: string | undefined;
  volumes: string[];
  images: string[];
  database: DatabasePlan | undefined;
  /// Why the database part is not in the plan, when it is not.
  databaseNote: string | undefined;
  backups: { dir: string; files: number }[];
  k3sUninstall: string | undefined;
}

export const SYSTEMD = "/etc/systemd/system";
const SERVER_UNITS = ["omegastar-zero.service", "omegastar-zero-update.service"];
const MODULE_UNIT = /^omz-svc-[a-z][a-z0-9_]{1,30}\.service$/;
/// The K3s drop-in that turns off K3s's Traefik and service load balancer.
const K3S_DROP_IN = "/etc/rancher/k3s/config.yaml.d/50-omegastar-zero.yaml";
const FIXED_PATHS = [
  "/usr/local/bin/omzero",
  "/usr/local/bin/omzero-tui",
  "/usr/local/lib/omegastar-zero",
  "/usr/local/share/omegastar-zero",
  "/usr/local/lib/omz-services",
  K3S_DROP_IN,
  "/etc/omegastar-zero",
];
/// The schemas the server makes for itself and its bundled services.
export const SERVER_SCHEMAS = ["omz", "keycloak", "vault", "zulip"];
const K3S_UNINSTALL = "/usr/local/bin/k3s-uninstall.sh";
/// The server's folders whose files a person may want to keep.
const KEEPSAKES = ["backups", "docs-blobs"];

/// Bounds of the steps that wait on K3s, in seconds.
const NAMESPACE_SECONDS = 300;
const SHORT_SECONDS = 60;

export const SYSTEM: Machine = {
  root: () => process.getuid?.() === 0,
  exists: (path) => existsSync(path),
  list: (dir) => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  },
  files: (dir) => {
    try {
      return readdirSync(dir, { recursive: true }).filter((name) => {
        try {
          return statSync(join(dir, String(name))).isFile();
        } catch {
          return false;
        }
      }).length;
    } catch {
      return 0;
    }
  },
  remove: (path) => rmSync(path, { recursive: true, force: true }),
  run: async (program, args, seconds) => {
    try {
      // The child gets the caller's environment as it is, `KUBECONFIG` included.
      const child = Bun.spawn(["timeout", "--kill-after=10", String(seconds), program, ...args], {
        env: process.env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      return { code: await child.exited, out: `${out}${err}`.trim() };
    } catch (error) {
      return { code: 127, out: error instanceof Error ? error.message : String(error) };
    }
  },
  has: (program) => Bun.which(program) !== null,
};

/// What the database holds of this install, read with the server's own connection.
export async function databasePlan(url: string): Promise<DatabasePlan> {
  const db = await Db.connect(url);
  try {
    const sql = db.sql;
    const [{ name } = { name: "" }] = await sql<{ name: string }[]>`SELECT current_database() AS name`;
    const tables = await sql<{ table: string }[]>`
      SELECT table_name AS table FROM information_schema.tables
      WHERE table_schema = 'omz' AND table_name IN ('services_modules', 'services_secrets')`;
    const has = (table: string): boolean => tables.some((row) => row.table === table);
    const modules = has("services_modules")
      ? await sql<{ id: string; role: string | null }[]>`SELECT id, db_role AS role FROM omz.services_modules ORDER BY id`
      : [];
    const engines = has("services_secrets")
      ? (await sql<{ module: string }[]>`
          SELECT module FROM omz.services_secrets WHERE name = ${DATABASE_PASSWORD} ORDER BY module`).map((row) => row.module)
      : [];
    const schemas = new Set(
      (await sql<{ schema: string }[]>`SELECT nspname AS schema FROM pg_namespace`).map((row) => row.schema),
    );
    const databases = new Set(
      (await sql<{ name: string }[]>`SELECT datname AS name FROM pg_database`).map((row) => row.name),
    );
    const roles = new Set((await sql<{ name: string }[]>`SELECT rolname AS name FROM pg_roles`).map((row) => row.name));
    const ids = [...new Set([...modules.map((row) => row.id), ...engines])].toSorted();
    return {
      name,
      databases: engines.map((id) => `${name}_${id}`).filter((one) => databases.has(one)),
      // A module's schema is its id; the server's own names are never a module's.
      schemas: [
        ...modules.map((row) => row.id).filter((id) => schemas.has(id) && !SERVER_SCHEMAS.includes(id) && id !== "public"),
        ...SERVER_SCHEMAS.filter((schema) => schemas.has(schema)),
      ],
      roles: [
        ...new Set([
          ...ids.map((id) => roleName(id, name)),
          ...modules.map((row) => row.role).filter((role): role is string => role !== null),
        ]),
      ]
        .filter((role) => roles.has(role))
        .toSorted(),
    };
  } finally {
    await db.close();
  }
}

/// `name` as a quoted SQL identifier.
function quoted(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/// Drops what [`databasePlan`] found: the engines' databases first, then the schemas, then the roles.
/// Answers one line per failure.
export async function dropDatabase(url: string, plan: DatabasePlan): Promise<string[]> {
  const failed: string[] = [];
  const db = await Db.connect(url);
  try {
    const sql = db.sql;
    const attempt = async (what: string, text: string): Promise<void> => {
      try {
        await sql.unsafe(text);
      } catch (error) {
        failed.push(`${what}: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    for (const name of plan.databases) {
      await attempt(`database ${name}`, `DROP DATABASE IF EXISTS ${quoted(name)} WITH (FORCE)`);
    }
    for (const schema of plan.schemas) {
      await attempt(`schema ${schema}`, `DROP SCHEMA IF EXISTS ${quoted(schema)} CASCADE`);
    }
    for (const role of plan.roles) {
      // A role still owns its grants in this database until they are dropped with it.
      await attempt(`role ${role}`, `DROP OWNED BY ${quoted(role)}`);
      await attempt(`role ${role}`, `DROP ROLE IF EXISTS ${quoted(role)}`);
    }
  } finally {
    await db.close();
  }
  return failed;
}

/// Reads what the install made. Nothing changes.
export async function makePlan(args: UninstallArgs, machine: Machine, read = databasePlan): Promise<Plan> {
  const config = Config.load(args.config);
  const units = [
    ...SERVER_UNITS,
    ...machine
      .list(SYSTEMD)
      .filter((name) => MODULE_UNIT.test(name))
      .toSorted(),
  ];
  const stateDirs = (dir: string): string[] =>
    machine
      .list(dir)
      .filter((name) => /^omz-svc-[a-z][a-z0-9_]{1,30}$/.test(name))
      .map((name) => join(dir, name));
  const paths = [
    ...units.flatMap((unit) => [join(SYSTEMD, unit), join(SYSTEMD, `${unit}.d`)]),
    ...FIXED_PATHS,
    config.dataDir,
    ...stateDirs("/var/lib"),
    ...stateDirs("/var/lib/private"),
    // The npm installer's cache, under the home of root, which ran it.
    ...new Set([join(homedir(), ".cache", "omegastar-zero"), "/root/.cache/omegastar-zero"]),
  ].filter((path) => machine.exists(path));
  const backups = KEEPSAKES.map((name) => join(config.dataDir, name))
    .map((dir) => ({ dir, files: machine.files(dir) }))
    .filter((one) => one.files > 0);

  let namespace: string | undefined;
  let k3sError: Plan["k3sError"];
  let listError: string | undefined;
  let volumes: string[] = [];
  let images: string[] = [];
  if (machine.has("k3s")) {
    const ns = config.runtime.namespaceOrDefault();
    // A missing namespace answers with nothing; any other failure means K3s could not be asked.
    const found = await machine.run(
      "k3s",
      ["kubectl", "get", "namespace", ns, "--ignore-not-found", "-o", "name"],
      SHORT_SECONDS,
    );
    if (found.code !== 0) {
      k3sError = { namespace: ns, why: why(found) };
    } else if (lines(found).includes(`namespace/${ns}`)) {
      namespace = ns;
      const claims = await machine.run(
        "k3s",
        ["kubectl", "get", "pvc", "-n", ns, "-o", "jsonpath={range .items[*]}{.metadata.name}{\"\\n\"}{end}"],
        SHORT_SECONDS,
      );
      volumes = lines(claims);
      const pods = await machine.run(
        "k3s",
        [
          "kubectl",
          "get",
          "pods",
          "-n",
          ns,
          "-o",
          "jsonpath={range .items[*]}{range .spec.initContainers[*]}{.image}{\"\\n\"}{end}{range .spec.containers[*]}{.image}{\"\\n\"}{end}{end}",
        ],
        SHORT_SECONDS,
      );
      images = [...new Set(lines(pods))].toSorted();
      const broken = [claims, pods].find((answer) => answer.code !== 0);
      if (broken !== undefined) listError = why(broken);
    }
  }

  let database: DatabasePlan | undefined;
  let databaseNote: string | undefined;
  const url = config.databaseUrl?.expose();
  if (args.keepDatabase) {
    databaseNote = "kept (--keep-database)";
  } else if (url === undefined) {
    databaseNote = "none configured";
  } else {
    try {
      database = await read(url);
    } catch (error) {
      databaseNote = `cannot be read, so it stays as it is: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  const k3sUninstall = args.k3s && machine.exists(K3S_UNINSTALL) ? K3S_UNINSTALL : undefined;
  return { units, paths, namespace, k3sError, listError, volumes, images, database, databaseNote, backups, k3sUninstall };
}

/// The last line a failed command printed, or its exit code when it printed nothing.
function why(answer: { code: number; out: string }): string {
  return lines({ code: 0, out: answer.out }).at(-1) ?? `exit ${answer.code}`;
}

function lines(answer: { code: number; out: string }): string[] {
  if (answer.code !== 0) return [];
  return answer.out
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/// The plan as lines for people.
/// With `done`, as a record of what went: without the advice to copy backups first.
export function describe(plan: Plan, done = false): string[] {
  const out: string[] = [];
  const list = (title: string, items: readonly string[]): void => {
    if (items.length === 0) return;
    out.push(`${title}:`);
    for (const item of items) out.push(`  ${item}`);
  };
  list("systemd units (stopped and disabled)", plan.units);
  if (plan.namespace !== undefined) {
    out.push(`K3s namespace ${plan.namespace}, with its services`);
    list("  and its volumes, with the files in them", plan.volumes);
    if (plan.listError !== undefined) out.push(`  its volumes and images cannot be listed (${plan.listError})`);
    list("container images", plan.images);
  } else if (plan.k3sError !== undefined) {
    out.push(`K3s namespace ${plan.k3sError.namespace}: cannot be checked (${plan.k3sError.why}), so it stays as it is`);
  }
  if (plan.database === undefined) {
    out.push(`database: ${plan.databaseNote ?? "none"}`);
  } else {
    out.push(`in database ${plan.database.name}, which itself stays:`);
    for (const schema of plan.database.schemas) out.push(`  schema ${schema}`);
    for (const name of plan.database.databases) out.push(`  database ${name}`);
    for (const role of plan.database.roles) out.push(`  role ${role}`);
  }
  list("files and folders", plan.paths);
  if (!done) for (const one of plan.backups) out.push(`copy these first if you need them: ${one.files} files in ${one.dir}`);
  if (plan.k3sUninstall !== undefined) out.push(`K3s itself, with ${plan.k3sUninstall}`);
  return out;
}

/// Carries out `plan`. Answers one line per step that failed; the other steps still ran.
export async function carryOut(
  plan: Plan,
  url: string | undefined,
  machine: Machine,
  drop = dropDatabase,
): Promise<string[]> {
  const failed: string[] = [];
  const step = async (what: string, program: string, args: readonly string[], seconds: number): Promise<void> => {
    const answer = await machine.run(program, args, seconds);
    if (answer.code !== 0) failed.push(`${what}: ${answer.out.split("\n").at(-1) ?? `exit ${answer.code}`}`);
  };
  // The server goes first, so it makes nothing new while the rest goes.
  for (const unit of plan.units) {
    if (machine.exists(join(SYSTEMD, unit))) await step(`stop ${unit}`, "systemctl", ["disable", "--now", unit], SHORT_SECONDS);
  }
  if (plan.namespace !== undefined) {
    await step(
      `delete namespace ${plan.namespace}`,
      "k3s",
      ["kubectl", "delete", "namespace", plan.namespace, "--wait=true", `--timeout=${NAMESPACE_SECONDS}s`],
      NAMESPACE_SECONDS + 30,
    );
    for (const image of plan.images) {
      // An image another workload still uses stays; that is not a failure of the uninstall.
      await machine.run("k3s", ["crictl", "rmi", image], SHORT_SECONDS);
    }
    if (plan.listError !== undefined) {
      failed.push(
        `K3s namespace ${plan.namespace}: its volumes and images cannot be listed: ${plan.listError}; check \`sudo k3s kubectl get pv\` and \`sudo k3s crictl images\``,
      );
    }
    // K3s's local volumes go a moment after their claims: wait for them, so nothing of the install stays behind.
    const left = await volumesLeft(plan.namespace, machine);
    if (typeof left === "string") {
      failed.push(`volumes of namespace ${plan.namespace} cannot be checked: ${left}; check \`sudo k3s kubectl get pv\``);
    } else if (left > 0) {
      failed.push(`${left} volumes of namespace ${plan.namespace} are still there: sudo k3s kubectl get pv`);
    }
  } else if (plan.k3sError !== undefined) {
    failed.push(
      `K3s namespace ${plan.k3sError.namespace}: cannot be checked: ${plan.k3sError.why}; check \`sudo k3s kubectl get ns\` and run the uninstall again`,
    );
  }
  if (plan.database !== undefined && url !== undefined) {
    try {
      failed.push(...(await drop(url, plan.database)));
    } catch (error) {
      failed.push(`database: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  for (const path of plan.paths) {
    try {
      machine.remove(path);
    } catch (error) {
      failed.push(`remove ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  await step("reload systemd", "systemctl", ["daemon-reload"], SHORT_SECONDS);
  if (plan.k3sUninstall !== undefined) await step("remove K3s", plan.k3sUninstall, [], NAMESPACE_SECONDS);
  return failed;
}

/// How many volumes of `namespace` are left after waiting up to a minute for K3s to delete them.
/// Answers why instead when K3s cannot be asked.
async function volumesLeft(namespace: string, machine: Machine): Promise<number | string> {
  let left = 0;
  for (let tries = 0; tries < 30; tries += 1) {
    const answer = await machine.run(
      "k3s",
      ["kubectl", "get", "pv", "-o", "jsonpath={range .items[*]}{.spec.claimRef.namespace}{\"\\n\"}{end}"],
      SHORT_SECONDS,
    );
    if (answer.code !== 0) return why(answer);
    left = lines(answer).filter((one) => one === namespace).length;
    if (left === 0) return 0;
    await Bun.sleep(2000);
  }
  return left;
}

/// `omzero uninstall`. Answers the exit code.
export async function run(args: UninstallArgs, machine: Machine = SYSTEM): Promise<number> {
  if (!machine.root()) {
    process.stderr.write("error: run it as root: sudo omzero uninstall\n");
    return 1;
  }
  const plan = await makePlan(args, machine);
  const shown = describe(plan);
  // Without an answer from K3s the plan may miss the namespace, so nothing at all goes.
  if (plan.k3sError !== undefined) {
    process.stdout.write(`This removes the server from this machine:\n${shown.join("\n")}\n`);
    process.stderr.write(
      `error: K3s does not answer (${plan.k3sError.why}), so nothing was removed: check \`sudo k3s kubectl get ns\`, then run \`sudo omzero uninstall --yes\` again\n`,
    );
    return 1;
  }
  if (!args.yes) {
    process.stdout.write(`This removes the server from this machine:\n${shown.join("\n")}\n`);
    process.stderr.write("Nothing was removed. Run `sudo omzero uninstall --yes` to remove all of it.\n");
    return 1;
  }
  const failed = await carryOut(plan, Config.load(args.config).databaseUrl?.expose(), machine);
  process.stdout.write(`Removed:\n${describe(plan, true).join("\n")}\n`);
  if (plan.database === undefined) process.stdout.write(`The database was not touched: ${plan.databaseNote ?? "none"}.\n`);
  if (plan.k3sUninstall === undefined) {
    process.stdout.write("K3s stays installed; `--k3s` removes it too.\n");
    if (plan.paths.includes(K3S_DROP_IN)) {
      process.stdout.write("K3s turns its Traefik and service load balancer back on at its next restart.\n");
    }
  }
  if (failed.length === 0) return 0;
  process.stderr.write(`These steps failed; run it again once the cause is fixed:\n${failed.map((one) => `  ${one}`).join("\n")}\n`);
  return 1;
}
