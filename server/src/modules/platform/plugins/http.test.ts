import { describe, expect, test } from "bun:test";

import { BadScheme, F64, parseJson, USER_AGENT } from "../../../core/index.ts";
import { testState } from "../../../core/testing.ts";
import type { File } from "./archive.ts";
import { digestOf, fetchManifest, type Incoming, isVersion, maxBundleBytes } from "./http.ts";
import { defaultManifest } from "./model.ts";

function bundle(files: [string, string][]): Incoming {
  const list: File[] = files.map(([path, bytes]) => ({ path, bytes: new TextEncoder().encode(bytes) }));
  return { url: null, manifest: defaultManifest(), files: list, warnings: [] };
}

function remote(url: string, version: string): Incoming {
  const manifest = { ...defaultManifest(), version };
  return { url, manifest, files: [], warnings: [] };
}

/**
 * A raw HTTP/1.1 server records each request head as received on a local port.
 * It accepts GET requests only.
 * The response uses raw bytes returned by `answer` for the request path.
 * With `null`, the server closes the connection after accepting the request, causing a reset.
 * Connections stay open for the next request, as in a keep-alive server.
 */
function rawServer(answer: (path: string) => string | null): { port: number; requests: string[]; stop(): void } {
  const requests: string[] = [];
  const server = Bun.listen<{ text: string }>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        socket.data = { text: "" };
      },
      data(socket, chunk) {
        socket.data.text += Buffer.from(chunk).toString("latin1");
        const end = socket.data.text.indexOf("\r\n\r\n");
        if (end === -1) return;
        const request = socket.data.text.slice(0, end + 4);
        socket.data.text = socket.data.text.slice(end + 4);
        requests.push(request);
        const reply = answer(request.slice(request.indexOf(" ") + 1, request.indexOf(" HTTP/1.1")));
        if (reply === null) socket.terminate();
        else socket.write(Buffer.from(reply, "latin1"));
      },
    },
  });
  return { port: server.port, requests, stop: () => server.stop(true) };
}

/** A raw `200 OK` response with `body`. */
function ok(body: string): string {
  return `HTTP/1.1 200 OK\r\ncontent-length: ${body.length}\r\n\r\n${body}`;
}

describe("plugins http", () => {
  test("versions_are_short_plain_labels", () => {
    const long = "1".repeat(64);
    for (const good of ["1.0.0", "r2", "1.0.0+build_7", "A-b", long]) expect(isVersion(good), good).toBe(true);
    const longer = "1".repeat(65);
    for (const bad of ["", "../1", "-1", ".1", "1 0", "1/0", longer]) expect(isVersion(bad), bad).toBe(false);
  });

  test("digests_follow_the_content_not_the_order", () => {
    const ab = digestOf(
      bundle([
        ["a.js", "1"],
        ["b.js", "2"],
      ]),
    );
    expect(ab.length).toBe(64);
    expect(/^[0-9a-fA-F]+$/.test(ab)).toBe(true);
    expect(
      digestOf(
        bundle([
          ["b.js", "2"],
          ["a.js", "1"],
        ]),
      ),
    ).toBe(ab);
    expect(
      digestOf(
        bundle([
          ["a.js", "1"],
          ["b.js", "3"],
        ]),
      ),
    ).not.toBe(ab);
    expect(
      digestOf(
        bundle([
          ["a.js", "1"],
          ["c.js", "2"],
        ]),
      ),
    ).not.toBe(ab);
    const one = digestOf(remote("https://a.example/x.js", "1"));
    expect(digestOf(remote("https://b.example/x.js", "1"))).not.toBe(one);
    expect(digestOf(remote("https://a.example/x.js", "2"))).not.toBe(one);
  });

  // A timed GET fetches the adjacent manifest.
  // Status warnings use `HTTP <code> <canonical reason>`, regardless of the server's reason phrase.
  // Other failures use the client, body-read or parse message.
  // For non-HTTP(S) schemes, the client's message is core's `BadScheme`.
  test("the manifest next to an entry is read with a get", async () => {
    const state = testState([]);
    const replies: Record<string, string | null> = {
      "/good/omegastar-plugin.json": ok('{"version":"2"}'),
      "/gone/omegastar-plugin.json": "HTTP/1.1 404 Gone Fishing\r\ncontent-length: 0\r\n\r\n",
      "/moved/omegastar-plugin.json": "HTTP/1.1 302 Found\r\nlocation: /bad/x.json\r\ncontent-length: 0\r\n\r\n",
      "/bad/x.json": ok("not json"),
      "/ftp/omegastar-plugin.json": "HTTP/1.1 302 Found\r\nlocation: ftp://example.com/x\r\ncontent-length: 0\r\n\r\n",
      "/reset/omegastar-plugin.json": null,
    };
    const raw = rawServer((path) => (path in replies ? (replies[path] ?? null) : "HTTP/1.1 500 x\r\ncontent-length: 0\r\n\r\n"));
    /** A warning text: a message, not a manifest. */
    const message = async (entry: string): Promise<string> => {
      const read = await fetchManifest(state, entry);
      if (typeof read !== "string") throw new Error(`${entry} read a manifest`);
      expect(read.length).toBeGreaterThan(0);
      return read;
    };
    try {
      const base = `http://127.0.0.1:${raw.port}`;
      expect(await fetchManifest(state, `${base}/good/remoteEntry.js`)).toEqual({ ...defaultManifest(), version: "2" });
      const sent = raw.requests[0] ?? "";
      const [line, ...fields] = sent.slice(0, sent.indexOf("\r\n\r\n")).split("\r\n");
      expect(line).toBe("GET /good/omegastar-plugin.json HTTP/1.1");
      const headers = fields.map((field) => [field.slice(0, field.indexOf(":")).toLowerCase(), field.slice(field.indexOf(":") + 1).trim()]);
      expect(headers.filter(([name]) => name === "host")).toEqual([["host", `127.0.0.1:${raw.port}`]]);
      expect(headers.filter(([name]) => name === "user-agent")).toEqual([["user-agent", USER_AGENT]]);
      expect(headers.filter(([name]) => name === "transfer-encoding")).toEqual([]);
      expect(await fetchManifest(state, `${base}/gone/remoteEntry.js`)).toBe("HTTP 404 Not Found");
      await message(`${base}/moved/remoteEntry.js`);
      expect(raw.requests.at(-1)?.startsWith("GET /bad/x.json HTTP/1.1\r\n")).toBe(true);
      expect(await fetchManifest(state, `${base}/ftp/remoteEntry.js`)).toBe(new BadScheme("ftp://example.com/x").message);
      await message(`${base}/reset/remoteEntry.js`);
      expect(await fetchManifest(state, "ftp://example.com/p/remoteEntry.js")).toBe(
        new BadScheme("ftp://example.com/p/omegastar-plugin.json").message,
      );
      const requests = raw.requests.length;
      await message("remoteEntry.js");
      expect(raw.requests.length).toBe(requests);
    } finally {
      raw.stop();
    }
  });

  // Not in the Rust tests: `max_mb.as_u64().unwrap_or(1).saturating_mul(1 << 20)` over the stored value, exact.
  test("the bundle budget is the stored u64 setting, exact and saturating", () => {
    const cases: [unknown, bigint][] = [
      [5, 5n << 20n],
      [new F64(5), 1n << 20n],
      [-1, 1n << 20n],
      ["5", 1n << 20n],
      [parseJson("17592186044415"), 18446744073708503040n],
      [parseJson("17592186044416"), 18446744073709551615n],
      [parseJson("9007199254740993"), 18446744073709551615n],
      [parseJson("18446744073709551615"), 18446744073709551615n],
      [parseJson("18446744073709551616"), 1n << 20n],
    ];
    for (const [stored, bytes] of cases) expect(maxBundleBytes(stored)).toBe(bytes);
  });
});
