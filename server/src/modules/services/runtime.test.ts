// Runtime behavior and the database-free health-check cases.

import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BadScheme, DAEMON_HOST, OmzError, RedirectError, SocketAddr, USER_AGENT } from "../../core/index.ts";
import { Access, serviceUrl, tlsParams } from "./database.ts";
import { EngineTls } from "./engines.ts";
import { fromValue, Manifest } from "./manifest.ts";
import {
  caPath,
  ctrMount,
  ctrUnmount,
  deploy,
  download,
  envPath,
  envText,
  Fetch,
  forget,
  healthy,
  HOST_PATHS,
  type ImageModule,
  imageSpec,
  k3sName,
  Kind,
  kindName,
  kindImage,
  kindOf,
  logs,
  policy,
  readBinary,
  remember,
  remembered,
  remove,
  tail,
  unit,
  unitText,
  waitHealthy,
  waitRolledOut,
} from "./runtime.ts";
import { testState } from "../../core/testing.ts";
import { rawServer } from "./pg/harness.ts";
import { Policy, Rollout } from "../../lib/runtime/index.ts";

function manifest(runtime: unknown): Manifest {
  return Manifest.parse(JSON.stringify({ id: "open_procure", name: "P", version: "1", runtime }));
}

const PROCURE: ImageModule = {
  id: "open_procure",
  image: "registry.example/p:1",
  port: 17500,
  health: "/health",
};

describe("runtime", () => {
  test("images_run_on_k3s_and_binaries_as_units", () => {
    const image = manifest({ image: "localhost/p:1" });
    const onK3s = kindOf(image);
    expect(onK3s).toEqual(Kind.K3s({ image: "localhost/p:1" }));
    if (onK3s === undefined) throw new Error("no kind");
    expect(kindName(onK3s)).toBe("k3s");
    const binary = kindOf(manifest({ binary: "https://example.com/p" }));
    if (binary === undefined) throw new Error("no kind");
    expect(kindName(binary)).toBe("systemd");
    expect(kindImage(onK3s)).toBe("localhost/p:1");
    expect(kindImage(binary)).toBeUndefined();
  });

  test("a_k3s_module_keeps_its_variables_secret", () => {
    const vars: [string, string][] = [
      ["PORT", "17500"],
      ["OMZ_MODULE_TOKEN", "omz_secret"],
    ];
    const spec = imageSpec(PROCURE, vars, undefined);
    expect(spec.name).toBe("omz-svc-open-procure");
    expect(k3sName("hello")).toBe("omz-svc-hello");
    const container = spec.containers[0];
    if (container === undefined) throw new Error("no container");
    expect([container.name, container.image]).toEqual(["module", "registry.example/p:1"]);
    expect(container.env).toEqual([]);
    const secret = container.secretEnv.map(([key, value]) => [key, value.expose()]);
    expect(secret).toEqual([
      ["PORT", "17500"],
      ["OMZ_MODULE_TOKEN", "omz_secret"],
    ]);
    const shape = imageSpec(PROCURE, [], undefined);
    expect(shape.containers[0]?.secretEnv.length).toBe(0);
  });

  test("a_k3s_module_is_ready_on_its_port_and_reaches_the_daemon_by_name", () => {
    const daemon = "192.0.2.5";
    const spec = imageSpec(PROCURE, [], daemon);
    expect(spec.containers[0]?.readiness).toEqual({ kind: "Http", port: 17500, path: "/health" });
    expect(spec.ports.map((p) => [p.name, p.port])).toEqual([["http", 17500]]);
    expect(spec.hostAliases.map((a) => [a.ip, a.hostnames])).toEqual([[daemon, [DAEMON_HOST]]]);
    expect(imageSpec(PROCURE, [], undefined).hostAliases.length).toBe(0);
  });

  test("images_on_k3s_are_read_through_a_read_only_mount_that_is_removed", () => {
    expect(ctrMount("x/p:1", "/m").join(" ")).toBe("ctr --namespace k8s.io images mount x/p:1 /m");
    expect(ctrUnmount("/m").join(" ")).toBe("ctr --namespace k8s.io images unmount --rm /m");
  });

  test("a_module_address_is_remembered_until_forgotten", () => {
    const addr = SocketAddr.parse("10.43.0.9:17500");
    if (addr === null) throw new Error("no address");
    remember("remembered_one", addr);
    expect(remembered("remembered_one")).toEqual(addr);
    expect(remembered("remembered_two")).toBeUndefined();
    forget("remembered_one");
    expect(remembered("remembered_one")).toBeUndefined();
  });

  test("each_module_has_its_unit_and_env_file", () => {
    expect(unit("hello")).toBe("omz-svc-hello.service");
    expect(envPath("/var/lib/omz", "hello")).toBe("/var/lib/omz/services/hello/env");
  });

  test("errors_keep_the_last_ten_lines_of_output", () => {
    const output = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n");
    const kept = tail(new TextEncoder().encode(output));
    expect(kept.startsWith("line 3")).toBe(true);
    expect(kept.endsWith("line 12")).toBe(true);
  });

  test("env_files_hold_one_variable_per_line_and_skip_line_breaks", () => {
    const vars: [string, string][] = [
      ["PORT", "17500"],
      ["BAD", "a\nb"],
      ["OMZ_URL", "http://127.0.0.1:7480"],
    ];
    expect(envText(vars)).toBe("PORT=17500\nOMZ_URL=http://127.0.0.1:7480\n");
  });

  test("a_change_replaces_a_module_and_an_update_always_does", () => {
    expect(policy(Fetch.IfMissing)).toBe(Policy.IfChanged);
    expect(policy(Fetch.Always)).toBe(Policy.Always);
  });

  test("units_run_the_binary_as_a_dynamic_user", () => {
    const text = unitText("hello", "Hello", "/var/lib/x/env");
    for (const line of [
      "Description=Omegastar Zero service module Hello (hello)",
      "EnvironmentFile=/var/lib/x/env",
      "ExecStart=/usr/local/lib/omz-services/hello/hello",
      "DynamicUser=yes",
      "StateDirectory=omz-svc-hello",
      "Restart=always",
      "WantedBy=multi-user.target",
    ]) {
      expect(text.split("\n")).toContain(line);
    }
  });
});

function local(port: number): SocketAddr {
  return SocketAddr.of("127.0.0.1", port);
}

/** A free local port: bound by a throwaway server, then released. */
function freePort(): number {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = server.port ?? 0;
  void server.stop(true);
  return port;
}

/**
 * `request` is a GET of `path` on `127.0.0.1:<port>` with the client's `user-agent` and no body. The other header
 * lines and their order are the HTTP library's.
 */
function expectGet(request: string | undefined, path: string, port: number): void {
  const text = request ?? "";
  const cut = text.indexOf("\r\n\r\n");
  const [line, ...fields] = text.slice(0, cut).split("\r\n");
  expect(line).toBe(`GET ${path} HTTP/1.1`);
  expect(text.slice(cut + 4)).toBe("");
  const headers = fields.map((field) => {
    const colon = field.indexOf(":");
    return [field.slice(0, colon).toLowerCase(), field.slice(colon + 1).trim()];
  });
  const values = (name: string): string[] => headers.filter(([n]) => n === name).map(([, v]) => v ?? "");
  expect(values("host")).toEqual([`127.0.0.1:${port}`]);
  expect(values("user-agent")).toEqual([USER_AGENT]);
  expect(values("content-length").filter((v) => v !== "0")).toEqual([]);
  expect(values("transfer-encoding")).toEqual([]);
}

function healthServer(port = 0): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    port,
    hostname: "127.0.0.1",
    fetch: (request) =>
      new URL(request.url).pathname === "/healthz" ? new Response("ok") : new Response("", { status: 404 }),
  });
}

/**
 * Whether process `pid` died: it has no `/proc` entry, or it is a zombie its parent has not reaped yet.
 * A SIGKILL takes effect once the process is scheduled again, so this asks until then, for at most `limitMs`.
 */
async function killed(pid: number, limitMs = 10_000): Promise<boolean> {
  const started = performance.now();
  for (;;) {
    let stat: string;
    try {
      stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    } catch {
      return true;
    }
    // The state follows the command name in parentheses: `<pid> (<comm>) <state> ...`.
    if (stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z")) return true;
    if (performance.now() - started >= limitMs) return false;
    await Bun.sleep(20);
  }
}

describe("health checks (database-free part of pg_tests.rs)", () => {
  // Not in the Rust tests: `services.logs` awaited `journalctl` inside the handler, so a client that went away
  // dropped the future and `kill_on_drop` killed it. The request's signal does the same here.
  test("journalctl is killed when the logs request goes away", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-journal-"));
    const pidFile = join(dir, "pid");
    writeFileSync(join(dir, "journalctl"), `#!/bin/sh\necho $$ > ${pidFile}\nexec sleep 30\n`);
    chmodSync(join(dir, "journalctl"), 0o755);
    const path = process.env["PATH"];
    process.env["PATH"] = `${dir}:${path ?? ""}`;
    try {
      const unitModule = fromValue({ id: "p", name: "P", version: "1", runtime: { binary: "https://example.com/p" } });
      const state = testState([]);
      const controller = new AbortController();
      const reading = logs(state, unitModule, 5, { signal: controller.signal });
      for (let i = 0; i < 100 && !existsSync(pidFile); i += 1) await Bun.sleep(20);
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      expect(() => process.kill(pid, 0)).not.toThrow();
      controller.abort(new Error("client went away"));
      await expect(reading).rejects.toThrow("client went away");
      expect(await killed(pid)).toBe(true);
      const gone = new AbortController();
      gone.abort(new Error("gone"));
      await expect(logs(state, unitModule, 5, { signal: gone.signal })).rejects.toThrow("gone");
      writeFileSync(join(dir, "journalctl"), "#!/bin/sh\necho line one\necho line two\n");
      expect(await logs(state, unitModule, 5, { signal: new AbortController().signal })).toBe("line one\nline two");
      expect(await logs(state, unitModule, 5)).toBe("line one\nline two");
    } finally {
      process.env["PATH"] = path;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Not in the Rust tests. v0.2.5 checked health through the Service right after the apply.
  // During an update the old pod answered that check, so the update reported a pod that was about to stop.
  test("an update on K3s waits until the new pod alone is left before its health check", async () => {
    const state = testState([]);
    const image = manifest({ image: "example.com/p:1", port: 3000 });
    const seen: string[] = [];
    const answers: Rollout[] = [Rollout.Waiting("old pod p-1 still runs"), Rollout.Waiting("new pod not ready")];
    await waitRolledOut(state, image, 10_000, (name) => {
      seen.push(name);
      return Promise.resolve(answers.shift() ?? Rollout.Done("p-2"));
    });
    expect(seen).toEqual(["omz-svc-open-procure", "omz-svc-open-procure", "omz-svc-open-procure"]);

    const stuck = await waitRolledOut(state, image, 0, () => Promise.resolve(Rollout.Waiting("old pod p-1 still runs")))
      .then(() => undefined, (e: unknown) => e);
    expect(OmzError.from(stuck).status()).toBe(504);
    expect(OmzError.from(stuck).body().error.code).toBe("service_unhealthy");
    expect(OmzError.from(stuck).body().error.message).toContain("old pod p-1 still runs");

    const failing = await waitRolledOut(state, image, 0, () => Promise.reject(new Error("kubectl timed out")))
      .then(() => undefined, (e: unknown) => e);
    expect(OmzError.from(failing).body().error.message).toContain("kubectl timed out");

    let asked = 0;
    const unitModule = manifest({ binary: "https://example.com/p", port: 3000 });
    await waitRolledOut(state, unitModule, 0, () => {
      asked += 1;
      return Promise.resolve(Rollout.Waiting("never"));
    });
    expect(asked).toBe(0);
  });

  test("health_checks_follow_the_service", async () => {
    const state = testState([]);
    const server = healthServer();
    const port = server.port ?? 0;
    try {
      await waitHealthy(state, local(port), "/healthz", 1000);
      const closed = freePort();
      const error = await waitHealthy(state, local(closed), "/healthz", 1000).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(OmzError.from(error).body().error.code).toBe("service_unhealthy");
      expect(OmzError.from(error).status()).toBe(504);
      const missing = `http://127.0.0.1:${port}/missing`;
      const answer = await healthy(state, missing);
      expect(answer?.startsWith("HTTP 404")).toBe(true);
      expect(answer).toBe("HTTP 404 Not Found");
      const late = freePort();
      let lateServer: ReturnType<typeof Bun.serve> | undefined;
      const timer = setTimeout(() => {
        lateServer = healthServer(late);
      }, 1200);
      try {
        await waitHealthy(state, local(late), "/healthz", 10_000);
      } finally {
        clearTimeout(timer);
        await lateServer?.stop(true);
      }
    } finally {
      await server.stop(true);
    }
  }, 20_000);

  test("an unhealthy service is named in the error with its path and limit", async () => {
    const state = testState([]);
    const closed = freePort();
    const error = await waitHealthy(state, SocketAddr.of("127.0.0.1", closed), "/healthz", 0).then(
      () => undefined,
      (e: unknown) => e,
    );
    const body = OmzError.from(error).body();
    const prefix = "the service did not answer /healthz with 2xx within 0s: ";
    expect(body.error.message.startsWith(prefix)).toBe(true);
    const reason = await healthy(state, `http://127.0.0.1:${closed}/healthz`);
    expect(reason).toBeTruthy();
    expect(body.error.message.slice(prefix.length)).toBe(reason ?? "");
    expect([OmzError.from(error).status(), body.error.code]).toEqual([504, "service_unhealthy"]);
    expect(body.error.hint).toBe("Read its logs with services.logs; it must listen on $HOST:$PORT.");
  });

  // Probes GET the path with the client's `user-agent` and no body.
  // An HTTP status is reported as `HTTP <code> <canonical reason>`, regardless of the service's reason phrase.
  // Failed requests report the client's message.
  // A redirect loop uses core's `RedirectError`.
  // URLs without a host never leave the client.
  test("health probes send a get and report failures", async () => {
    const state = testState([]);
    const raw = rawServer((request) => {
      const path = request.slice("GET ".length, request.indexOf(" HTTP/1.1"));
      if (path === "/loop") return "HTTP/1.1 302 Found\r\nlocation: /loop\r\ncontent-length: 0\r\n\r\n";
      return "HTTP/1.1 404 Gone Fishing\r\ncontent-length: 0\r\n\r\n";
    });
    try {
      const base = `http://127.0.0.1:${raw.port}`;
      expect(await healthy(state, `${base}/healthz`)).toBe("HTTP 404 Not Found");
      expectGet(raw.requests[0], "/healthz", raw.port);
      expect(await healthy(state, `${base}/loop`)).toBe(new RedirectError(`${base}/loop`).message);
      const requests = raw.requests.length;
      expect(await healthy(state, "http://")).toBeTruthy();
      expect(raw.requests.length).toBe(requests);
    } finally {
      raw.stop();
    }
  });
});

/** Whether `path` is there, a link included (`existsSync` follows links). */
function there(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

describe("binary modules on the host", () => {
  // Not in the Rust tests. A purge left the unit's state directory, /var/lib/private/omz-svc-<id>, so a module
  // installed again found the files of the one before.
  test("a_purge_deletes_the_state_directory_of_a_binary_module", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-host-"));
    const saved = { ...HOST_PATHS };
    const path = process.env["PATH"];
    HOST_PATHS.units = join(dir, "units");
    HOST_PATHS.state = join(dir, "state");
    HOST_PATHS.binaries = join(dir, "binaries");
    const unitFile = join(HOST_PATHS.units, "omz-svc-zzstate.service");
    const own = join(HOST_PATHS.state, "private", "omz-svc-zzstate");
    const link = join(HOST_PATHS.state, "omz-svc-zzstate");
    // A systemctl that writes down each call and whether the unit file is there; its clean fails when told to.
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "systemctl"),
      `#!/bin/sh\nif [ -f '${unitFile}' ]; then known=unit; else known=no-unit; fi\n` +
        `echo "$* $known" >> '${dir}/calls'\n` +
        `if [ "$1" = clean ]; then\n  if [ -f '${dir}/fail' ]; then exit 1; fi\n  rm -rf '${own}' '${link}'\nfi\n`,
    );
    chmodSync(join(bin, "systemctl"), 0o755);
    const calls = (): string[] => readFileSync(join(dir, "calls"), "utf8").split("\n").filter((l) => l !== "");
    const installed = (): void => {
      mkdirSync(HOST_PATHS.units, { recursive: true });
      writeFileSync(unitFile, "[Unit]\n");
      rmSync(link, { force: true });
      mkdirSync(own, { recursive: true });
      writeFileSync(join(own, "notes"), "kept by the module");
      symlinkSync(own, link);
      mkdirSync(join(HOST_PATHS.binaries, "zzstate"), { recursive: true });
      writeFileSync(join(HOST_PATHS.binaries, "zzstate", "zzstate"), "binary");
    };
    const state = testState([]);
    state.config().dataDir = join(dir, "data");
    const module = fromValue({ id: "zzstate", name: "S", version: "1", runtime: { binary: "/opt/s" } });
    process.env["PATH"] = `${bin}:${path ?? ""}`;
    try {
      installed();
      await remove(state, module, 17500);
      expect([there(unitFile), there(own), there(link)], "a removal keeps the data").toEqual([false, true, true]);
      expect(calls().some((call) => call.startsWith("clean "))).toBe(false);
      installed();
      await remove(state, module, 17500, { purge: true });
      expect(calls()).toContain("clean --what=state omz-svc-zzstate.service unit");
      expect([there(unitFile), there(own), there(link)]).toEqual([false, false, false]);
      // When systemctl cannot clean, the directory and its link are deleted by hand.
      installed();
      writeFileSync(join(dir, "fail"), "");
      await remove(state, module, 17500, { purge: true });
      expect([there(unitFile), there(own), there(link)]).toEqual([false, false, false]);
    } finally {
      process.env["PATH"] = path;
      Object.assign(HOST_PATHS, saved);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Not fixed in v0.2.5. The env file cannot hold the PEM of DATABASE_CA.
  // Yet DATABASE_URL named a file in /tmp that nothing wrote for a unit, so the unit could not connect.
  test("a_unit_reads_the_database_root_certificate_the_server_writes_beside_its_binary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-ca-"));
    const saved = { ...HOST_PATHS };
    const path = process.env["PATH"];
    HOST_PATHS.units = join(dir, "units");
    HOST_PATHS.state = join(dir, "state");
    HOST_PATHS.binaries = join(dir, "binaries");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "systemctl"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(bin, "systemctl"), 0o755);
    const program = join(dir, "program");
    writeFileSync(program, "binary");
    chmodSync(program, 0o755);
    const state = testState([]);
    state.config().dataDir = join(dir, "data");
    const module = fromValue({ id: "zzca", name: "C", version: "1", runtime: { binary: program } });
    const env = envPath(state.config().dataDir, "zzca");
    const pem = "-----BEGIN CERTIFICATE-----\nMIIBroot\n-----END CERTIFICATE-----\n";
    const server = new URL("postgres://omz:pw@db.example.com:5432/omz?sslmode=verify-full");
    const own = Access.Own("omz_svc_zzca_abc123");
    const url = (tls: EngineTls): string =>
      (serviceUrl(server, "zzca", own, "s3cret", tlsParams("zzca", "libpq", tls)) as URL).toString();
    const checked = url(EngineTls.Verify(pem, true));
    const withCa: [string, string][] = [
      ["PORT", "17500"],
      ["DATABASE_URL", checked],
      ["DATABASE_CA", pem],
      ["OMZ_DB_SCHEMA", "zzca"],
    ];
    const file = caPath("zzca");
    process.env["PATH"] = `${bin}:${path ?? ""}`;
    try {
      expect(file).toBe(join(HOST_PATHS.binaries, "zzca", "database-ca.pem"));
      await deploy(state, module, 17500, withCa, Fetch.IfMissing);
      const named = checked.replace(
        "sslrootcert=%2Ftmp%2Fomz-zzca-database-ca.pem",
        new URLSearchParams([["sslrootcert", file]]).toString(),
      );
      expect(named).not.toBe(checked);
      expect(readFileSync(env, "utf8")).toBe(
        `PORT=17500\nDATABASE_URL=${named}\nDATABASE_CA_FILE=${file}\nOMZ_DB_SCHEMA=zzca\n`,
      );
      expect(new URL(named).searchParams.get("sslrootcert")).toBe(file);
      expect(readFileSync(file, "utf8")).toBe(pem);
      expect(statSync(file).mode & 0o777).toBe(0o644);
      // The unit file is the same with or without a certificate.
      const unitFile = join(HOST_PATHS.units, unit("zzca"));
      expect(readFileSync(unitFile, "utf8")).toBe(unitText("zzca", "C", env));
      // A module on K3s gets its variables as they are, with the PEM in its Secret and the file in /tmp.
      const pod = imageSpec({ id: "zzca", image: "x/c:1", port: 17500, health: "/h" }, withCa, undefined);
      expect(pod.containers[0]?.secretEnv.map(([key, value]) => [key, value.expose()])).toEqual(withCa);

      // Without a root certificate the env file is what it always was, and the old certificate goes.
      const plain: [string, string][] = [
        ["PORT", "17500"],
        ["DATABASE_URL", url(EngineTls.NoVerify)],
        ["OMZ_DB_SCHEMA", "zzca"],
      ];
      await deploy(state, module, 17500, plain, Fetch.IfMissing);
      expect(readFileSync(env, "utf8")).toBe(envText(plain));
      expect(readFileSync(unitFile, "utf8")).toBe(unitText("zzca", "C", env));
      expect(there(file)).toBe(false);

      // A removal deletes the certificate with the binary, and so does a purge.
      await deploy(state, module, 17500, withCa, Fetch.IfMissing);
      expect(there(file)).toBe(true);
      await remove(state, module, 17500);
      expect([there(file), there(env)]).toEqual([false, false]);
      await deploy(state, module, 17500, withCa, Fetch.IfMissing);
      await remove(state, module, 17500, { purge: true });
      expect([there(file), there(env)]).toEqual([false, false]);
    } finally {
      process.env["PATH"] = path;
      Object.assign(HOST_PATHS, saved);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("binaries on the server", () => {
  // Not in the Rust tests. v0.2.5 read any path as root and installed the copy with mode 0755, so an admin could
  // install {"binary": "/etc/shadow"} and read it from any module. A path is taken only when it names a regular
  // file, not a link, that everyone may already read and that has an execute bit.
  test("only a regular file everyone may read and run is copied from a path", async () => {
    const state = testState([]);
    const dir = mkdtempSync(join(tmpdir(), "omz-binary-"));
    const file = (name: string, mode: number): string => {
      const path = join(dir, name);
      writeFileSync(path, `${name} bytes`);
      chmodSync(path, mode);
      return path;
    };
    const refused = async (source: string): Promise<void> => {
      const error = OmzError.from(await readBinary(state, source).then(() => undefined, (e: unknown) => e));
      expect([error.status(), error.body().error.code], source).toEqual([400, "invalid_binary"]);
      expect(Object.keys(error.body().error.fields ?? {})).toEqual(["runtime.binary"]);
    };
    try {
      const program = file("program", 0o755);
      expect(new TextDecoder().decode(await readBinary(state, program))).toBe("program bytes");
      expect(new TextDecoder().decode(await readBinary(state, `file://${program}`))).toBe("program bytes");
      expect(new TextDecoder().decode(await readBinary(state, file("read_only", 0o555)))).toBe("read_only bytes");
      const link = join(dir, "link");
      symlinkSync(program, link);
      await refused(link);
      await refused(`file://${link}`);
      await refused(file("plain", 0o644));
      await refused(file("private", 0o700));
      await refused(file("unreadable", 0o711));
      const folder = join(dir, "folder");
      mkdirSync(folder, { mode: 0o755 });
      await refused(folder);
      const fifo = join(dir, "fifo");
      expect(Bun.spawnSync(["mkfifo", "-m", "0755", fifo]).exitCode).toBe(0);
      await refused(fifo);
      const missing = OmzError.from(
        await readBinary(state, join(dir, "missing")).then(() => undefined, (e: unknown) => e),
      );
      expect([missing.status(), missing.body().error.code]).toEqual([502, "service_runtime_failed"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("binary downloads", () => {
  // TypeScript only: `download` is `get(source).timeout(DOWNLOAD).send()`, a 4xx or 5xx refused and `bytes()`.
  // Every failure is a 502 `service_runtime_failed` reading `cannot download <source>: ` and then
  // `HTTP <code> <canonical reason>` for a status, else the client's message.
  test("downloads send a get and fail with service_runtime_failed", async () => {
    const state = testState([]);
    const replies: Record<string, string> = {
      "/bin": "HTTP/1.1 200 OK\r\ncontent-length: 3\r\n\r\nabc",
      "/custom": "HTTP/1.1 404 Gone Fishing\r\ncontent-length: 0\r\n\r\n",
      "/canonical": "HTTP/1.1 503 Service Unavailable\r\ncontent-length: 0\r\n\r\n",
      "/empty": "HTTP/1.1 404 \r\ncontent-length: 0\r\n\r\n",
      "/unknown": "HTTP/1.1 499 \r\ncontent-length: 0\r\n\r\n",
      "/escaped": 'HTTP/1.1 418 Caf\xe9 "x"\\y\r\ncontent-length: 0\r\n\r\n',
      "/ftp": "HTTP/1.1 302 Found\r\nlocation: ftp://example.com/x\r\ncontent-length: 0\r\n\r\n",
      "/short": "HTTP/1.1 200 OK\r\ncontent-length: 10\r\nconnection: close\r\n\r\nabc",
    };
    const raw = rawServer((request) => {
      const path = request.slice("GET ".length, request.indexOf(" HTTP/1.1"));
      return path === "/reset" ? null : (replies[path] ?? "HTTP/1.1 500 Internal Server Error\r\ncontent-length: 0\r\n\r\n");
    });
    const failed = async (source: string): Promise<string> => {
      const error = await download(state, source).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(OmzError.from(error).status()).toBe(502);
      expect(OmzError.from(error).body().error.code).toBe("service_runtime_failed");
      const message = OmzError.from(error).body().error.message;
      const prefix = `cannot download ${source}: `;
      expect(message.startsWith(prefix)).toBe(true);
      expect(message.length).toBeGreaterThan(prefix.length);
      return message.slice(prefix.length);
    };
    try {
      const base = `http://127.0.0.1:${raw.port}`;
      expect(new TextDecoder().decode(await download(state, `${base}/bin`))).toBe("abc");
      expectGet(raw.requests[0], "/bin", raw.port);
      expect(await failed(`${base}/custom`)).toBe("HTTP 404 Not Found");
      expect(await failed(`${base}/canonical`)).toBe("HTTP 503 Service Unavailable");
      expect(await failed(`${base}/empty`)).toBe("HTTP 404 Not Found");
      expect(await failed(`${base}/unknown`)).toBe("HTTP 499 <unknown status code>");
      expect(await failed(`${base}/escaped`)).toBe("HTTP 418 I'm a Teapot");
      expect(await failed(`${base}/ftp`)).toBe(new BadScheme("ftp://example.com/x").message);
      await failed(`${base}/short`);
      await failed(`${base}/reset`);
      await failed(`http://127.0.0.1:${freePort()}/bin`);
      const requests = raw.requests.length;
      await failed("http://");
      expect(raw.requests.length).toBe(requests);
    } finally {
      raw.stop();
    }
  });
});
