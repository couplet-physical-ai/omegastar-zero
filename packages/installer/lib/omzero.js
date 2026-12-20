import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = "couplet-physical-ai/omegastar-zero";

const TARGETS = {
  "linux-x64": "x86_64-unknown-linux-gnu",
  "linux-arm64": "aarch64-unknown-linux-gnu",
  "darwin-x64": "x86_64-apple-darwin",
  "darwin-arm64": "aarch64-apple-darwin",
};

export function packageVersion() {
  const path = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
  return JSON.parse(readFileSync(path, "utf8")).version;
}

export function target(platform, arch) {
  const found = TARGETS[`${platform}-${arch}`];
  if (!found) {
    throw new Error(
      `omzero has no release build for ${platform} ${arch}; supported: linux and macOS on x64 or arm64`,
    );
  }
  return found;
}

export function releaseBase(version, env) {
  const base = env.OMZ_RELEASE_BASE || `https://github.com/${REPO}/releases/download/v${version}`;
  return base.replace(/\/+$/, "");
}

export function cacheDir(version, env) {
  const root = env.XDG_CACHE_HOME || join(homedir(), ".cache");
  return join(root, "omegastar-zero", "bin", version);
}

export function expectedSum(sums, name) {
  for (const line of sums.split("\n")) {
    const match = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (match && match[2] === name) {
      return match[1].toLowerCase();
    }
  }
  throw new Error(`SHA256SUMS has no entry for ${name}`);
}

const MB = 1024 * 1024;

function megabytes(bytes) {
  return `${Math.round(bytes / MB)} MB`;
}

// A download's progress for the log: a line at every tenth of the file and at least every 2 seconds.
// Without a known size, the lines name what arrived so far, every 2 seconds.
export function progressLog(log, now = Date.now) {
  const start = now();
  let lastAt = start;
  let lastTenth = 0;
  return (received, total) => {
    const at = now();
    const tenth = total > 0 ? Math.floor((received * 10) / total) : 0;
    if (tenth <= lastTenth && at - lastAt < 2_000) {
      return;
    }
    if (total > 0 && received >= total) {
      return;
    }
    lastTenth = Math.max(lastTenth, tenth);
    lastAt = at;
    const seconds = Math.max(1, Math.round((at - start) / 1_000));
    log(total > 0
      ? `omegastar-zero: downloaded ${megabytes(received)} of ${megabytes(total)} (${Math.floor((received * 100) / total)} %, ${seconds} s)`
      : `omegastar-zero: downloaded ${megabytes(received)} (${seconds} s)`);
  };
}

export function fetchBytes(url, redirects = 5, onProgress = undefined) {
  if (url.startsWith("file:")) {
    return Promise.resolve(readFileSync(fileURLToPath(url)));
  }
  const client = url.startsWith("https:") ? https : http;
  return new Promise((resolve, reject) => {
    const request = client.get(url, { headers: { "user-agent": "omegastar-zero-installer" } }, (res) => {
      const { statusCode = 0, headers } = res;
      if (statusCode >= 300 && statusCode < 400 && headers.location) {
        res.resume();
        if (redirects === 0) {
          reject(new Error(`too many redirects fetching ${url}`));
          return;
        }
        resolve(fetchBytes(new URL(headers.location, url).toString(), redirects - 1, onProgress));
        return;
      }
      if (statusCode !== 200) {
        res.resume();
        reject(new Error(`GET ${url} returned HTTP ${statusCode}`));
        return;
      }
      const chunks = [];
      const total = Number(headers["content-length"] ?? 0);
      let received = 0;
      res.on("data", (chunk) => {
        chunks.push(chunk);
        received += chunk.length;
        onProgress?.(received, Number.isFinite(total) ? total : 0);
      });
      res.on("end", () => resolve(Buffer.concat(chunks)));
      res.on("error", reject);
    });
    request.setTimeout(120_000, () => request.destroy(new Error(`timed out fetching ${url}`)));
    request.on("error", reject);
  });
}

function untar(archive, dir) {
  return new Promise((resolve, reject) => {
    const child = spawn("tar", ["-xzf", archive, "-C", dir], { stdio: ["ignore", "ignore", "inherit"] });
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`tar could not unpack ${archive} (exit ${code})`)),
    );
  });
}

export const SUM_FILE = ".archive-sha256";

export function splitArgs(args) {
  const rest = [...args];
  let refresh = false;
  const at = rest[0] === "--refresh" ? 0 : rest[0] === "install" ? rest.indexOf("--refresh") : -1;
  if (at >= 0) {
    rest.splice(at, 1);
    refresh = true;
  }
  return { refresh, args: rest };
}

function readCachedSum(dir) {
  try {
    return readFileSync(join(dir, SUM_FILE), "utf8").trim();
  } catch {
    return "";
  }
}

export async function ensureBinary({ version, platform, arch, env, refresh = false, log = () => {} }) {
  const dir = cacheDir(version, env);
  const binary = join(dir, "omzero");
  const name = `omzero-${target(platform, arch)}.tar.gz`;
  const base = releaseBase(version, env);
  const cached = existsSync(binary) ? readCachedSum(dir) : "";
  let sums;
  try {
    sums = (await fetchBytes(`${base}/SHA256SUMS`)).toString("utf8");
  } catch (error) {
    if (cached && !refresh) {
      log(`omegastar-zero: could not check for a newer v${version} build (${error.message}); using the cached one`);
      return binary;
    }
    throw error;
  }
  const want = expectedSum(sums, name);
  if (cached === want && !refresh) {
    return binary;
  }
  if (cached) {
    log(refresh
      ? `omegastar-zero: --refresh: downloading v${version} again`
      : `omegastar-zero: the cached v${version} binary is not the published build; downloading it again`);
  }
  log(`omegastar-zero: downloading ${name} (v${version})`);
  const archive = await fetchBytes(`${base}/${name}`, 5, progressLog(log));
  const got = createHash("sha256").update(archive).digest("hex");
  if (got !== want) {
    throw new Error(`checksum mismatch for ${name}: expected ${want}, got ${got}`);
  }
  log(`omegastar-zero: checksum verified (sha256 ${got.slice(0, 12)}…)`);
  const partial = `${dir}.partial-${process.pid}`;
  rmSync(partial, { recursive: true, force: true });
  mkdirSync(partial, { recursive: true });
  try {
    const file = join(partial, name);
    writeFileSync(file, archive);
    await untar(file, partial);
    rmSync(file);
    if (!existsSync(join(partial, "omzero"))) {
      throw new Error(`${name} does not contain omzero`);
    }
    writeFileSync(join(partial, SUM_FILE), `${got}\n`);
    rmSync(dir, { recursive: true, force: true });
    renameSync(partial, dir);
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    throw error;
  }
  return binary;
}

export function run(binary, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: "inherit" });
    process.on("SIGINT", () => {});
    process.on("SIGHUP", () => {});
    process.on("SIGTERM", () => child.kill("SIGTERM"));
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal }));
  });
}
