import { describe, expect, spyOn, test } from "bun:test";
import zlib, { gunzipSync } from "node:zlib";

import { acceptsGzip, cacheControl, compressible, etagOf, IMMUTABLE, kept, notModified, REVALIDATE } from "./cache.ts";

function accepts(value: string | null): boolean {
  return acceptsGzip(new Headers(value === null ? {} : { "accept-encoding": value }));
}

describe("plugin file caching", () => {
  test("only content-hashed chunks under assets/ are immutable", () => {
    const immutable = [
      "assets/Board-DGau1J7_.js",
      "assets/utils-qsI1p8T2.js",
      "assets/hostInit-i7Jyjvfc.js",
      "assets/_virtual_mf-localSharedImportMap___mfe_internal__example_tasks_board__mf_owner__1-n7-tIh8Z.js",
      "assets/style-1a2b3c4d.css",
      "assets/utils-j2F5NlOi.js",
    ];
    const revalidated = [
      "remoteEntry.js",
      "omegastar-plugin.json",
      "Board-DGau1J7_.js",
      "assets/app-settings.js",
      "assets/Board.js",
      "assets/deep/Board-DGau1J7_.js",
      "assets/Board-DGau1J7.js",
      "x/assets/Board-DGau1J7_.js",
      // Words and numbers an author may reuse with new bytes; a hash without a digit is revalidated as well.
      "assets/page-Settings.js",
      "assets/app-Overview.css",
      "assets/build-20261220.js",
      "assets/dist-BwgFDWnJ.js",
    ];
    expect(immutable.map(cacheControl)).toEqual(immutable.map(() => IMMUTABLE));
    expect(revalidated.map(cacheControl)).toEqual(revalidated.map(() => REVALIDATE));
  });

  test("text, scripts, styles, JSON and SVG are compressible", () => {
    const yes = ["text/javascript; charset=utf-8", "text/css; charset=utf-8", "application/json", "image/svg+xml"];
    const no = ["image/png", "font/woff2", "application/octet-stream", "image/webp"];
    expect(yes.map(compressible)).toEqual([true, true, true, true]);
    expect(no.map(compressible)).toEqual([false, false, false, false]);
  });

  test("gzip follows Accept-Encoding", () => {
    expect([accepts(null), accepts("gzip, deflate, br"), accepts("br"), accepts("gzip;q=0"), accepts("*")]).toEqual([
      false,
      true,
      false,
      false,
      true,
    ]);
  });

  test("the tag names the version digest, the path and the encoding", () => {
    const tag = etagOf("a".repeat(64), "remoteEntry.js", false);
    expect(tag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(etagOf("a".repeat(64), "remoteEntry.js", true)).toBe(`${tag.slice(0, -1)}-gzip"`);
    expect(etagOf("b".repeat(64), "remoteEntry.js", false)).not.toBe(tag);
    expect(etagOf("a".repeat(64), "assets/x.js", false)).not.toBe(tag);
    const ask = (value: string) => notModified(new Headers({ "if-none-match": value }), tag);
    const answers = [ask(tag), ask(`W/${tag}`), ask(`"x", ${tag}`), ask("*"), ask('"x"')];
    expect(answers).toEqual([true, true, true, true, false]);
    expect(notModified(new Headers(), tag)).toBe(false);
  });

  test("bytes are read once per key and gzip is made once", async () => {
    let loads = 0;
    const load = () => {
      loads += 1;
      return Promise.resolve(new TextEncoder().encode("export const x = 1;".repeat(50)));
    };
    const key = ["acme.board", "1.0.0", crypto.randomUUID(), "remoteEntry.js"];
    const plain = await kept(key, false, load);
    expect(plain.gzip).toBeNull();
    const both = await kept(key, true, load);
    expect(new TextDecoder().decode(gunzipSync(both.gzip as Uint8Array))).toBe("export const x = 1;".repeat(50));
    expect(await kept(key, true, load)).toBe(both);
    expect(loads).toBe(1);
  });

  test("requests that come together share one read and one compression on zlib's threads", async () => {
    const text = "export const x = 1;".repeat(5_000);
    let loads = 0;
    const load = () => {
      loads += 1;
      return Promise.resolve(new TextEncoder().encode(text));
    };
    const key = ["acme.board", "1.0.0", crypto.randomUUID(), "assets/Board-DGau1J7_.js"];
    // A start's stampede: about ten requests for one file before the first read lands, a few without gzip.
    const onThread = spyOn(Bun, "gzipSync");
    const onWorkers = spyOn(zlib, "gzip");
    try {
      const all = await Promise.all(Array.from({ length: 10 }, (_, n) => kept(key, n % 3 !== 1, load)));
      expect([loads, onThread.mock.calls.length, onWorkers.mock.calls.length]).toEqual([1, 0, 1]);
      for (const held of all) {
        expect(new TextDecoder().decode(held.bytes)).toBe(text);
        expect(new TextDecoder().decode(gunzipSync(held.gzip as Uint8Array))).toBe(text);
      }
    } finally {
      onThread.mockRestore();
      onWorkers.mockRestore();
    }
  });

  test("callers that want gzip while the plain bytes are on their way share one compression", async () => {
    let loads = 0;
    const load = () => {
      loads += 1;
      return Promise.resolve(new TextEncoder().encode("export const y = 2;".repeat(500)));
    };
    const key = ["acme.board", "1.0.0", crypto.randomUUID(), "remoteEntry.js"];
    const onThread = spyOn(Bun, "gzipSync");
    const onWorkers = spyOn(zlib, "gzip");
    try {
      const [plain, ...zipped] = await Promise.all([kept(key, false, load), kept(key, true, load), kept(key, true, load)]);
      expect(plain?.gzip).toBeNull();
      for (const held of zipped) {
        expect(new TextDecoder().decode(gunzipSync(held.gzip as Uint8Array))).toBe("export const y = 2;".repeat(500));
      }
      expect([loads, onThread.mock.calls.length, onWorkers.mock.calls.length]).toEqual([1, 0, 1]);
    } finally {
      onThread.mockRestore();
      onWorkers.mockRestore();
    }
  });

  test("a failed read fails every caller that joined it and is not kept", async () => {
    let loads = 0;
    const failing = () => {
      loads += 1;
      return Promise.reject(new Error("read failed"));
    };
    const key = ["acme.board", "1.0.0", crypto.randomUUID(), "remoteEntry.js"];
    const answers = await Promise.allSettled([kept(key, true, failing), kept(key, false, failing), kept(key, true, failing)]);
    expect(answers.map((answer) => answer.status)).toEqual(["rejected", "rejected", "rejected"]);
    expect(loads).toBe(1);
    const held = await kept(key, true, () => {
      loads += 1;
      return Promise.resolve(new TextEncoder().encode("export const z = 3;"));
    });
    expect(new TextDecoder().decode(gunzipSync(held.gzip as Uint8Array))).toBe("export const z = 3;");
    expect(loads).toBe(2);
  });
});
