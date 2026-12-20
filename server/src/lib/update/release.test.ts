import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { CURRENT, UpdateError } from "./errors.ts";
import {
  assetUrl,
  download,
  excerpt,
  fetch,
  httpClient,
  type HttpFetch,
  Judgement,
  LATEST_API,
  latest,
  Manifest,
  Progress,
  type Release,
  Source,
} from "./release.ts";
import { sha256 } from "./sums.ts";
import { Version } from "./version.ts";

function release(version: string): Release {
  return {
    version,
    notes: "",
    notes_url: null,
    published_at: null,
    assets: {},
    base: null,
    manifest: null,
  };
}

function judge(current: string, of: Release): Judgement {
  return Judgement.of(Version.parse(current), of);
}

function isManual(judgement: Judgement, words: string): boolean {
  return judgement.verdict === "manual" && judgement.reason.includes(words);
}

function env(pairs: [string, string][]): (name: string) => string | undefined {
  return (name) => pairs.find(([key]) => key === name)?.[1];
}

function withManifest(manifest: Manifest): Release {
  return { ...release("0.2.6"), manifest };
}

function at(done: number, total: number | undefined): number | undefined {
  return new Progress(done, total).percent();
}

async function rejection(run: () => Promise<unknown>): Promise<UpdateError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof UpdateError) return error;
    throw error;
  }
  throw new Error("expected an UpdateError");
}

function tempdir(): string {
  return mkdtempSync(join(tmpdir(), "omz-release-"));
}

describe("release", () => {
  test("the source is the base then the api then github", () => {
    expect(Source.fromEnv(env([]))).toEqual(Source.api(LATEST_API));
    expect(Source.fromEnv(env([])).describe()).toBe("GitHub Releases");
    expect(Source.fromEnv(env([["OMZ_RELEASE_API", "https://ghe.example.com/api/latest"]]))).toEqual(
      Source.api("https://ghe.example.com/api/latest"),
    );
    const base = Source.fromEnv(
      env([
        ["OMZ_RELEASE_BASE", "file:///srv/release/ "],
        ["OMZ_RELEASE_API", "https://ghe.example.com/api/latest"],
      ]),
    );
    expect(base).toEqual(Source.base("file:///srv/release"));
    expect(base.describe()).toBe("file:///srv/release");
    expect(Source.fromEnv(env([["OMZ_RELEASE_BASE", "  "]]))).toEqual(Source.fromEnv(env([])));
  });

  test("only newer releases of the same major without a manual mark install in place", () => {
    expect(judge("0.2.4", release("0.2.4"))).toEqual(Judgement.UpToDate);
    expect(judge("0.2.4", release("0.2.3"))).toEqual(Judgement.UpToDate);
    expect(judge("0.2.4", release("0.2.5"))).toEqual(Judgement.Newer);
    expect(judge("0.2.4", release("0.3.0"))).toEqual(Judgement.Newer);
    expect(judge("0.2.4-test", release("0.2.4"))).toEqual(Judgement.Newer);
    expect(isManual(judge("0.2.4", release("1.0.0")), "new major version")).toBe(true);
    const marked = release("0.2.5");
    marked.notes = "Fixes.\n\n`manual_upgrade`\n";
    expect(isManual(judge("0.2.4", marked), "manual_upgrade")).toBe(true);
    marked.notes = "Not a manual_upgrade: fine";
    expect(judge("0.2.4", marked)).toEqual(Judgement.Newer);
    expect(() => Judgement.of(Version.parse("0.2.4"), release("latest"))).toThrow(UpdateError);
  });

  test("the manifest can ask for the installer", () => {
    const plain: Manifest = { ...Manifest.default(), version: "0.2.6" };
    expect(judge("0.2.4", withManifest({ ...plain }))).toEqual(Judgement.Newer);
    const manual: Manifest = { ...plain, manual: true };
    expect(isManual(judge("0.2.4", withManifest(manual)), "marked for a manual upgrade")).toBe(true);
    const from: Manifest = { ...plain, min_from: "0.2.5" };
    expect(isManual(judge("0.2.4", withManifest({ ...from })), "only from 0.2.5")).toBe(true);
    expect(judge("0.2.5", withManifest(from))).toEqual(Judgement.Newer);
    const other: Manifest = { ...plain, version: "0.2.7" };
    expect(isManual(judge("0.2.4", withManifest(other)), "update.json for 0.2.7")).toBe(true);
    const unnamed: Manifest = { ...plain, version: "" };
    expect(judge("0.2.4", withManifest(unnamed))).toEqual(Judgement.Newer);
  });

  test("assets come from the list or under the base", () => {
    const listed = release("0.2.5");
    listed.assets.SHA256SUMS = "https://dl.example.com/v0.2.5/SHA256SUMS";
    expect(assetUrl(listed, "SHA256SUMS")).toBe("https://dl.example.com/v0.2.5/SHA256SUMS");
    let missing: unknown;
    try {
      assetUrl(listed, "omzero-x.tar.gz");
    } catch (error) {
      missing = error;
    }
    expect(missing instanceof UpdateError && missing.variant.kind === "NoAsset").toBe(true);
    listed.base = "file:///srv/rel";
    expect(assetUrl(listed, "omzero-x.tar.gz")).toBe("file:///srv/rel/omzero-x.tar.gz");
  });

  test("the excerpt keeps short notes and cuts long ones at a line", () => {
    const notes = release("0.2.5");
    notes.notes = "  Short notes.\n";
    expect(excerpt(notes, 100)).toBe("Short notes.");
    notes.notes = `${"a".repeat(50)}\n${"b".repeat(100)}`;
    expect(excerpt(notes, 80)).toBe(`${"a".repeat(50)}…`);
    notes.notes = "c".repeat(100);
    expect(excerpt(notes, 10)).toBe(`${"c".repeat(10)}…`);
  });

  test("progress is a whole percent of a known total", () => {
    expect(at(0, 200)).toBe(0);
    expect(at(150, 200)).toBe(75);
    expect(at(300, 200)).toBe(100);
    expect(at(5, undefined)).toBeUndefined();
    expect(at(5, 0)).toBeUndefined();
  });

  test("a release directory names its version in update.json or latest.json", async () => {
    const dir = tempdir();
    try {
      const base = `file://${dir}`;
      const source = Source.base(base);
      const http = httpClient();
      expect((await rejection(() => latest(http, source))).variant.kind).toBe("NoVersion");
      writeFileSync(
        join(dir, "latest.json"),
        '{"version":"0.2.5","notes":"See the notes.","pub_date":"2026-12-20T03:00:00Z"}',
      );
      const desktop = await latest(http, source);
      expect([desktop.version, desktop.notes]).toEqual(["0.2.5", "See the notes."]);
      expect(desktop.manifest).toBeNull();
      expect(assetUrl(desktop, "SHA256SUMS")).toBe(`${base}/SHA256SUMS`);
      writeFileSync(
        join(dir, "update.json"),
        '{"version":"0.2.6","min_from":"0.2.4","manual":false,"notes_url":"https://example.com/notes"}',
      );
      const found = await latest(http, source);
      expect(found.version).toBe("0.2.6");
      expect(found.notes_url).toBe("https://example.com/notes");
      expect(found.published_at).toBe("2026-12-20T03:00:00Z");
      expect(found.manifest?.min_from).toBe("0.2.4");
      writeFileSync(join(dir, "update.json"), "{not json");
      expect((await rejection(() => latest(http, source))).variant.kind).toBe("Json");
      writeFileSync(join(dir, "update.json"), '{"manual":true}');
      expect((await rejection(() => latest(http, source))).variant.kind).toBe("NoVersion");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("file downloads are hashed and report their size", async () => {
    const dir = tempdir();
    try {
      writeFileSync(join(dir, "a.tar.gz"), "archive");
      const http = httpClient();
      const url = `file://${dir}/a.tar.gz`;
      const to = join(dir, "copy");
      const seen: Progress[] = [];
      const sum = await download(http, url, to, (p) => seen.push(p));
      expect(sum).toBe(sha256(new TextEncoder().encode("archive")));
      expect(readFileSync(to, "utf8")).toBe("archive");
      expect(seen).toEqual([new Progress(7, 7)]);
      const missing = `file://${dir}/none`;
      expect((await rejection(() => fetch(http, missing))).variant.kind).toBe("Missing");
      expect((await rejection(() => download(http, missing, join(dir, "gone"), () => {}))).variant.kind).toBe("Missing");
      expect(existsSync(join(dir, "gone"))).toBe(false);
      const unwritable = await rejection(() => download(http, url, join(dir, "no/such/dir"), () => {}));
      expect(unwritable.variant).toMatchObject({ kind: "Io", path: join(dir, "no/such/dir") });
      expect((await rejection(() => fetch(http, "file://example.com/release/update.json"))).variant.kind).toBe("Url");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The HTTP tests cover reqwest's headers, statuses, redirects, and download progress.
// They exercise core's `HttpClient`.
describe("release over http", () => {
  test("fetch sends the user agent and accept, follows redirects and maps the statuses", async () => {
    const heads: string[][] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        // node:http adds a `connection` header line reqwest did not send (release notes); the rest is reqwest's.
        const entries = [...request.headers.entries()].filter(([name]) => name !== "connection");
        heads.push(entries.map(([name, value]) => `${name}: ${value}`));
        const path = new URL(request.url).pathname;
        if (path === "/update.json") return new Response('{"version":"0.2.6"}');
        if (path === "/moved") return Response.redirect("/update.json", 302);
        if (path === "/broken") return new Response("no", { status: 500 });
        if (path === "/slow") return Bun.sleep(5_000).then(() => new Response("late"));
        return new Response("gone", { status: 404 });
      },
    });
    const base = `http://127.0.0.1:${server.port}`;
    try {
      const http = httpClient();
      expect(new TextDecoder().decode(await fetch(http, `${base}/moved`))).toBe('{"version":"0.2.6"}');
      // Bun's `Headers` lists them sorted by name.
      expect(heads[0]).toEqual([
        "accept: application/vnd.github+json, application/json, */*",
        `host: 127.0.0.1:${server.port}`,
        `user-agent: omegastar-zero/${CURRENT}`,
      ]);
      expect(heads.length).toBe(2);
      expect((await rejection(() => fetch(http, `${base}/none`))).variant.kind).toBe("Missing");
      const broken = await rejection(() => fetch(http, `${base}/broken`));
      expect(broken.variant).toEqual({ kind: "Status", url: `${base}/broken`, status: 500 });
      expect((await rejection(() => fetch(http, "http://127.0.0.1:1/x"))).variant.kind).toBe("Http");
      // Each request carries its own limit (`RequestBuilder::timeout`, 30 s here), which cancels it.
      const limits: (number | undefined)[] = [];
      const short: HttpFetch = (url, init) => {
        limits.push(init?.timeoutMs);
        return http(url, { ...init, timeoutMs: 200 });
      };
      const started = Date.now();
      expect((await rejection(() => fetch(short, `${base}/slow`))).variant.kind).toBe("Http");
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(limits).toEqual([30_000]);
    } finally {
      void server.stop(true);
    }
  });

  test("downloads stream to the file with their progress", async () => {
    const dir = tempdir();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        if (new URL(request.url).pathname !== "/a.tar.gz") return new Response("", { status: 404 });
        return new Response("archive", { headers: { "content-length": "7" } });
      },
    });
    try {
      const to = join(dir, "copy");
      const seen: Progress[] = [];
      const limits: (number | undefined)[] = [];
      const client = httpClient();
      const http: HttpFetch = (url, init) => {
        limits.push(init?.timeoutMs);
        return client(url, init);
      };
      const sum = await download(http, `http://127.0.0.1:${server.port}/a.tar.gz`, to, (p) => seen.push(p));
      expect(sum).toBe(sha256(new TextEncoder().encode("archive")));
      expect(readFileSync(to, "utf8")).toBe("archive");
      expect(seen[0]).toEqual(new Progress(0, 7));
      expect(seen.at(-1)).toEqual(new Progress(7, 7));
      expect(limits).toEqual([30 * 60_000]);
      const missing = await rejection(() => download(http, `http://127.0.0.1:${server.port}/b`, to, () => {}));
      expect(missing.variant.kind).toBe("Missing");
    } finally {
      void server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  // Reqwest without the gzip feature does not decode response bodies.
  // A CDN may label a .tar.gz asset with `content-encoding: gzip`.
  // The downloader must save its original bytes so its SHA-256 matches SHA256SUMS.
  test("a gzip-labelled asset is saved byte for byte, not decoded", async () => {
    const dir = tempdir();
    const archive = gzipSync(Buffer.from("tar bytes inside"));
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(archive, {
          headers: { "content-type": "application/gzip", "content-encoding": "gzip", "content-length": String(archive.length) },
        }),
    });
    try {
      const to = join(dir, "copy.tar.gz");
      const sum = await download(httpClient(), `http://127.0.0.1:${server.port}/omzero.tar.gz`, to, () => {});
      expect(new Uint8Array(readFileSync(to))).toEqual(new Uint8Array(archive));
      expect(sum).toBe(sha256(archive));
    } finally {
      void server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
