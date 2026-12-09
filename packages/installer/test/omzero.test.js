import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { cacheDir, ensureBinary, expectedSum, packageVersion, releaseBase, target } from "../lib/omzero.js";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "omzero.js");
const VERSION = packageVersion();
const NAME = `omzero-${target(process.platform, process.arch)}.tar.gz`;

const FAKE = `#!/bin/sh
printf '%s\\n' "$@"
exit "\${FAKE_EXIT:-0}"
`;

let root;
let server;
let base;
const hits = [];

function release(dir, { corrupt = false, binary = true } = {}) {
  const stage = join(dir, "stage");
  mkdirSync(join(stage, "web"), { recursive: true });
  writeFileSync(join(stage, "omzero"), FAKE);
  chmodSync(join(stage, "omzero"), 0o755);
  writeFileSync(join(stage, "web", "index.html"), "<p>app</p>");
  const entries = binary ? ["omzero", "web"] : ["web"];
  execFileSync("tar", ["-czf", join(dir, NAME), "-C", stage, ...entries]);
  const sum = createHash("sha256").update(readFileSync(join(dir, NAME))).digest("hex");
  const listed = corrupt ? "0".repeat(64) : sum;
  writeFileSync(join(dir, "SHA256SUMS"), `${"1".repeat(64)}  other.tar.gz\n${listed}  ${NAME}\n`);
  rmSync(stage, { recursive: true });
}

function omzero(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: { ...process.env, ...env },
      timeout: 30_000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), "omz-installer-"));
  for (const name of ["good", "bad", "empty"]) {
    mkdirSync(join(root, name));
    release(join(root, name), { corrupt: name === "bad", binary: name !== "empty" });
  }
  server = createServer((req, res) => {
    hits.push(req.url);
    if (req.url.startsWith("/moved/")) {
      res.writeHead(302, { location: req.url.replace("/moved/", "/good/") });
      res.end();
      return;
    }
    const file = join(root, req.url);
    if (!existsSync(file)) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200);
    res.end(readFileSync(file));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  rmSync(root, { recursive: true, force: true });
});

test("maps each supported platform to its release target", () => {
  assert.equal(target("linux", "x64"), "x86_64-unknown-linux-gnu");
  assert.equal(target("linux", "arm64"), "aarch64-unknown-linux-gnu");
  assert.equal(target("darwin", "x64"), "x86_64-apple-darwin");
  assert.equal(target("darwin", "arm64"), "aarch64-apple-darwin");
  assert.throws(() => target("win32", "x64"), /no release build for win32 x64/);
  assert.throws(() => target("linux", "ia32"), /no release build for linux ia32/);
});

test("downloads from the release of the package version unless overridden", () => {
  assert.equal(
    releaseBase("1.2.3", {}),
    "https://github.com/couplet-physical-ai/omegastar-zero/releases/download/v1.2.3",
  );
  assert.equal(releaseBase("1.2.3", { OMZ_RELEASE_BASE: "http://h/r//" }), "http://h/r");
});

test("caches under XDG_CACHE_HOME or ~/.cache by version", () => {
  assert.equal(cacheDir("1.2.3", { XDG_CACHE_HOME: "/c" }), "/c/omegastar-zero/bin/1.2.3");
  assert.match(cacheDir("1.2.3", {}), /\/\.cache\/omegastar-zero\/bin\/1\.2\.3$/);
});

test("reads the checksum for one file from SHA256SUMS", () => {
  const a = "a".repeat(64);
  const b = "B".repeat(64);
  const sums = `${a}  x.tar.gz\n${b} *y.tar.gz\n`;
  assert.equal(expectedSum(sums, "x.tar.gz"), a);
  assert.equal(expectedSum(sums, "y.tar.gz"), "b".repeat(64));
  assert.throws(() => expectedSum(sums, "z.tar.gz"), /no entry for z\.tar\.gz/);
  assert.throws(() => expectedSum(`${a}  x.tar.gz.sig`, "x.tar.gz"), /no entry/);
});

test("downloads, verifies, caches and runs the binary with every argument and its exit code", async () => {
  const cache = mkdtempSync(join(root, "cache-"));
  const env = { XDG_CACHE_HOME: cache, OMZ_RELEASE_BASE: `${base}/moved/`, FAKE_EXIT: "7" };
  hits.length = 0;
  const first = await omzero(["install", "--yes", "two words"], env);
  assert.equal(first.status, 7, first.stderr);
  assert.equal(first.stdout, "install\n--yes\ntwo words\n");
  assert.match(first.stderr, new RegExp(`downloading ${NAME}`));
  const dir = join(cache, "omegastar-zero", "bin", VERSION);
  assert.deepEqual(readdirSync(dir).sort(), ["omzero", "web"]);
  assert.equal(readFileSync(join(dir, "web", "index.html"), "utf8"), "<p>app</p>");
  assert.deepEqual(readdirSync(join(cache, "omegastar-zero", "bin")), [VERSION]);
  assert.ok(hits.includes(`/good/${NAME}`) && hits.includes("/good/SHA256SUMS"));

  hits.length = 0;
  const second = await omzero(["status"], { ...env, FAKE_EXIT: "0" });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout, "status\n");
  assert.equal(second.stderr, "");
  assert.deepEqual(hits, []);
});

test("refuses an archive whose checksum does not match and caches nothing", async () => {
  const cache = mkdtempSync(join(root, "cache-"));
  const out = await omzero(["status"], { XDG_CACHE_HOME: cache, OMZ_RELEASE_BASE: `${base}/bad` });
  assert.equal(out.status, 1);
  assert.equal(out.stdout, "");
  assert.match(out.stderr, new RegExp(`checksum mismatch for ${NAME}: expected 0{64}, got [0-9a-f]{64}`));
  assert.deepEqual(readdirSync(cache), []);
});

test("refuses an archive without omzero and leaves no partial directory", async () => {
  const cache = mkdtempSync(join(root, "cache-"));
  const out = await omzero(["status"], { XDG_CACHE_HOME: cache, OMZ_RELEASE_BASE: `${base}/empty` });
  assert.equal(out.status, 1);
  assert.match(out.stderr, new RegExp(`${NAME} does not contain omzero`));
  assert.deepEqual(readdirSync(join(cache, "omegastar-zero", "bin")), []);
});

test("reports a missing release", async () => {
  const cache = mkdtempSync(join(root, "cache-"));
  await assert.rejects(
    ensureBinary({ version: "9.9.9", platform: process.platform, arch: process.arch, env: {
      XDG_CACHE_HOME: cache,
      OMZ_RELEASE_BASE: `${base}/nothing`,
    } }),
    /returned HTTP 404/,
  );
});

test("reads a release from a local directory URL", async () => {
  const cache = mkdtempSync(join(root, "cache-"));
  const binary = await ensureBinary({
    version: VERSION,
    platform: process.platform,
    arch: process.arch,
    env: { XDG_CACHE_HOME: cache, OMZ_RELEASE_BASE: pathToFileURL(join(root, "good")).toString() },
  });
  assert.equal(binary, join(cache, "omegastar-zero", "bin", VERSION, "omzero"));
  assert.ok(existsSync(binary));
});
