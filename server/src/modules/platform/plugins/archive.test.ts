import { describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { crc32, deflateRawSync, gzipSync } from "node:zlib";

import { errorBody, errorStatus } from "../error.ts";
import { contentType, unpack } from "./archive.ts";

// builders (the Rust tests use tar::Builder, flate2's GzEncoder and zip::ZipWriter)

const enc = new TextEncoder();

function bytes(text: string | Uint8Array): Uint8Array {
  return typeof text === "string" ? enc.encode(text) : text;
}

function octal(value: number, width: number): Uint8Array {
  // tar's `octal_into`: zero padded, NUL last.
  const text = value.toString(8).padStart(width - 1, "0");
  return enc.encode(`${text}\0`);
}

interface TarHeader {
  name: string;
  size: number;
  type?: string;
  mode?: number;
  link?: string;
  /** `ustar` (POSIX) instead of the GNU magic `tar::Header::new_gnu` writes. */
  ustar?: boolean;
  prefix?: string;
}

/** One 512-byte header block with a valid checksum. */
function header(h: TarHeader): Uint8Array {
  const block = new Uint8Array(512);
  block.set(enc.encode(h.name).subarray(0, 100), 0);
  block.set(octal(h.mode ?? 0o644, 8), 100);
  block.set(octal(0, 8), 108);
  block.set(octal(0, 8), 116);
  block.set(octal(h.size, 12), 124);
  block.set(octal(0, 12), 136);
  block[156] = (h.type ?? "0").charCodeAt(0);
  if (h.link !== undefined) block.set(enc.encode(h.link), 157);
  block.set(enc.encode(h.ustar === true ? "ustar\u000000" : "ustar  \u0000"), 257);
  if (h.prefix !== undefined) block.set(enc.encode(h.prefix), 345);
  block.fill(0x20, 148, 156);
  const sum = block.reduce((a, b) => a + b, 0);
  block.set(enc.encode(`${sum.toString(8).padStart(6, "0")}\0 `), 148);
  return block;
}

function padded(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(Math.ceil(data.length / 512) * 512);
  out.set(data);
  return out;
}

/** A tar member: header plus data. */
function member(h: Omit<TarHeader, "size">, data: string | Uint8Array = ""): Uint8Array[] {
  const body = bytes(data);
  return [header({ ...h, size: body.length }), padded(body)];
}

/** The raw tar of `parts`, closed with the two zero blocks `Builder::finish` writes. */
function tarOf(parts: Uint8Array[][]): Uint8Array {
  return Buffer.concat([...parts.flat(), new Uint8Array(1024)]);
}

function tgz(files: [string, string | Uint8Array][]): Uint8Array {
  return gzipSync(tarOf(files.map(([path, data]) => member({ name: path }, data))));
}

interface ZipFileSpec {
  name: string;
  data: string | Uint8Array;
  method?: number;
  mode?: number;
  flags?: number;
  size?: number;
  crc?: number;
  /** The stored bytes, instead of `data` compressed. */
  raw?: Uint8Array;
}

/** A zip like `zip::ZipWriter` with `SimpleFileOptions::default()` writes: deflated, Unix 0o644. */
function zip(files: (ZipFileSpec | [string, string | Uint8Array])[]): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const item of files) {
    const spec: ZipFileSpec = Array.isArray(item) ? { name: item[0], data: item[1] } : item;
    const data = bytes(spec.data);
    const name = enc.encode(spec.name);
    const method = spec.method ?? 8;
    const stored = spec.raw ?? (method === 8 ? deflateRawSync(data) : data);
    const crc = spec.crc ?? crc32(data) >>> 0;
    const size = spec.size ?? data.length;
    const flags = spec.flags ?? 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, stored);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((spec.mode ?? 0o100644) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + stored.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

async function paths(body: Uint8Array): Promise<string[]> {
  return (await unpack(body, 1 << 20)).map((f) => f.path);
}

/** The message of a refusal, which is always `400 invalid_spec`. */
// The library refused it. Its own message follows this prefix; the message is not contract and is not pinned.
const UNREADABLE = "bundle: cannot be read: ";

async function refusal(body: Uint8Array, max: number | bigint): Promise<string> {
  try {
    await unpack(body, max);
  } catch (error) {
    expect(errorStatus(error)).toBe(400);
    expect(errorBody(error).error.code).toBe("invalid_spec");
    return errorBody(error).error.message;
  }
  throw new Error("expected a refusal");
}

const text = (data: Uint8Array): string => Buffer.from(data).toString("latin1");

describe("plugin bundles", () => {
  test("both_formats_unpack_and_lose_one_wrapping_folder", async () => {
    const files: [string, string][] = [
      ["dist/remoteEntry.js", "entry"],
      ["dist/assets/a.js", "a"],
    ];
    expect(await paths(tgz(files))).toEqual(["remoteEntry.js", "assets/a.js"]);
    expect(await paths(zip(files))).toEqual(["remoteEntry.js", "assets/a.js"]);
    const rooted: [string, string][] = [
      ["omegastar-plugin.json", "{}"],
      ["x/remoteEntry.js", "e"],
    ];
    expect(await paths(zip(rooted))).toEqual(["omegastar-plugin.json", "x/remoteEntry.js"]);
    const mixed: [string, string][] = [
      ["a/x.js", "x"],
      ["b/y.js", "y"],
    ];
    expect(await paths(tgz(mixed))).toEqual(["a/x.js", "b/y.js"]);
    const unpacked = await unpack(tgz(files), 10);
    expect(text(unpacked[0]?.bytes ?? new Uint8Array())).toBe("entry");
  });

  test("bad_bundles_are_refused", async () => {
    expect(await refusal(enc.encode("plain text"), 100)).toBe("bundle: is neither a .zip nor a .tar.gz");
    const big: [string, Uint8Array][] = [["a.js", new Uint8Array(64).fill(0x78)]];
    expect(await refusal(tgz(big), 63)).toContain("max_bundle_mb");
    expect((await unpack(tgz(big), 64)).length).toBe(1);
    const pair: [string, Uint8Array][] = [
      ["a.js", new Uint8Array(60).fill(0x78)],
      ["b.js", new Uint8Array(60).fill(0x79)],
    ];
    expect(await refusal(tgz(pair), 119)).toContain("max_bundle_mb");
    expect((await unpack(tgz(pair), 120)).length).toBe(2);
    const dotted: [string, string][] = [["a/../b.js", "x"]];
    expect((await refusal(zip(dotted), 100)).startsWith("bundle/a/../b.js: paths are relative")).toBe(true);
    const twice: [string, string][] = [
      ["a.js", "x"],
      ["a.js", "y"],
    ];
    expect(await refusal(tgz(twice), 100)).toBe("bundle/a.js: appears twice");
    const cut = tgz(big).subarray(0, 20);
    expect((await refusal(cut, 100)).startsWith("bundle: cannot be read")).toBe(true);
  });

  test("folders_are_skipped_links_refused_and_files_counted", async () => {
    const linked = gzipSync(
      tarOf([
        member({ name: "assets/", type: "5", mode: 0o755 }),
        member({ name: "assets/a.js" }, "a"),
        member({ name: "b.js", type: "2", mode: 0, link: "assets/a.js" }),
      ]),
    );
    expect(await refusal(linked, 100)).toBe("bundle/b.js: is not a regular file");
    const names = Array.from({ length: 1001 }, (_, i) => `f${i}.js`);
    const many: [string, string][] = names.map((n) => [n, "x"]);
    expect((await unpack(tgz(many.slice(0, 1000)), 1 << 20)).length).toBe(1000);
    expect(await refusal(tgz(many), 1 << 20)).toBe("bundle: has more than 1000 files");
    const folders = tgz([["assets/a.js", "a"]]);
    expect(await paths(folders)).toEqual(["a.js"]);
  });

  test("a_leading_dot_slash_and_macos_extras_are_accepted", async () => {
    // `tar -C dist -czf x.tgz .`: every entry starts with `./`, the folder `./` included.
    const dotted = gzipSync(
      tarOf([
        member({ name: "./", type: "5", mode: 0o755 }),
        member({ name: "./omegastar-plugin.json" }, "{}"),
        member({ name: "./remoteEntry.js" }, "e"),
        member({ name: "./assets/", type: "5", mode: 0o755 }),
        member({ name: "./assets/a.js" }, "a"),
      ]),
    );
    expect(await paths(dotted)).toEqual(["omegastar-plugin.json", "remoteEntry.js", "assets/a.js"]);
    expect(await paths(zip([["./remoteEntry.js", "e"], ["./assets/a.js", "a"]]))).toEqual([
      "remoteEntry.js",
      "assets/a.js",
    ]);
    // A Finder zip: `__MACOSX/` and `.DS_Store` are left out, so the `dist/` folder is unwrapped.
    const finder: [string, string][] = [
      ["dist/remoteEntry.js", "e"],
      ["dist/.DS_Store", "x"],
      ["__MACOSX/dist/._remoteEntry.js", "m"],
      ["__MACOSX/._dist", "m"],
      ["dist/assets/a.js", "a"],
    ];
    expect(await paths(zip(finder))).toEqual(["remoteEntry.js", "assets/a.js"]);
    expect(await paths(tgz(finder))).toEqual(["remoteEntry.js", "assets/a.js"]);
    // Skipped files count against neither the size nor the number of files, and their data is passed over.
    const extras: [string, Uint8Array][] = [
      ["./.DS_Store", new Uint8Array(4096).fill(0x78)],
      ["./a.js", bytes("a")],
    ];
    expect((await unpack(tgz(extras), 1)).map((f) => [f.path, text(f.bytes)])).toEqual([["a.js", "a"]]);
    const many: [string, string][] = Array.from({ length: 1000 }, (_, i) => [`f${i}.js`, "x"]);
    const withMac: [string, string][] = [...many, ["__MACOSX/._f0.js", "m"], ["assets/.DS_Store", "x"]];
    expect((await unpack(zip(withMac), 1 << 20)).length).toBe(1000);
    // Only one `./` goes; the path rule still refuses the rest.
    const twice: [string, string][] = [["././a.js", "x"]];
    expect((await refusal(tgz(twice), 100)).startsWith("bundle/./a.js: paths are relative")).toBe(true);
  });

  test("content_types_follow_extensions", () => {
    const cases: [string, string][] = [
      ["remoteEntry.js", "text/javascript; charset=utf-8"],
      ["a.css", "text/css; charset=utf-8"],
      ["a.js.map", "application/json"],
      ["logo.svg", "image/svg+xml"],
      ["font.woff2", "font/woff2"],
      ["font.woff", "font/woff"],
      ["index.html", "text/html; charset=utf-8"],
      ["a.png", "image/png"],
      ["a.jpg", "image/jpeg"],
      ["a.jpeg", "image/jpeg"],
      ["a.webp", "image/webp"],
      ["LICENSE.txt", "text/plain; charset=utf-8"],
      ["README", "application/octet-stream"],
    ];
    for (const [path, want] of cases) {
      expect(contentType(path), path).toBe(want);
    }
  });

  // tar-stream and yauzl read the archives.
  // Each test names differences from the Rust crates by the release-note item in "Release notes".
  // The text after "cannot be read: " comes from the libraries and is not pinned.

  test("tar long names, pax paths and ustar prefixes give the path", async () => {
    const long = `dist/${"d".repeat(120)}/a.js`;
    const archive = gzipSync(
      tarOf([
        member({ name: "././@LongLink", type: "L" }, `${long}\0`),
        member({ name: long.slice(0, 100) }, "a"),
        member({ name: "PaxHeader", type: "x" }, "20 path=dist/pax.js\n"),
        member({ name: "ignored.js" }, "p"),
        member({ name: "pax_global_header", type: "g" }, "15 comment=hi\n"),
        member({ name: "b.js", ustar: true, prefix: "dist/deep" }, "b"),
      ]),
    );
    expect(await paths(archive)).toEqual([`${"d".repeat(120)}/a.js`, "pax.js", "deep/b.js"]);
    const sized = gzipSync(
      tarOf([member({ name: "PaxHeader", type: "x" }, "10 size=2\n"), [header({ name: "a.js", size: 9 }), padded(enc.encode("ab"))]]),
    );
    expect((await unpack(sized, 100)).map((f) => text(f.bytes))).toEqual(["ab"]);
    // One leading `./` goes (0.3.0; v0.2.5 refused it), a second one stays and is refused.
    expect(await paths(gzipSync(tarOf([member({ name: "./a.js" }, "a")])))).toEqual(["a.js"]);
    expect(await refusal(gzipSync(tarOf([member({ name: "././a.js" }, "a")])), 100)).toStartWith(
      "bundle/./a.js: paths are relative",
    );
    // Extension headers are counted as the tar crate counted them.
    // A long name, long link or pax header that no member follows is refused.
    for (const type of ["L", "K", "x"]) {
      const body = type === "x" ? "16 path=long.js\n" : "long.js\0";
      expect(await refusal(gzipSync(tarOf([member({ name: "x", type }, body)])), 100), type).toStartWith(UNREADABLE);
    }
    // Two long names, two long links or two pax headers for one member are refused.
    for (const [type, one, two] of [
      ["L", "a.js\0", "b.js\0"],
      ["K", "a.js\0", "b.js\0"],
      ["x", "13 path=a.js\n", "13 path=b.js\n"],
    ] as const) {
      const twice = tarOf([member({ name: "e", type }, one), member({ name: "e", type }, two), member({ name: "c" })]);
      expect(await refusal(gzipSync(twice), 100), type).toStartWith(UNREADABLE);
    }
    // A long name and a pax header for one member are fine, and so is a long name before each of two members.
    const each = gzipSync(
      tarOf([
        member({ name: "L", type: "L" }, "a.js\0"),
        member({ name: "PaxHeader", type: "x" }, "17 comment=hello\n"),
        member({ name: "c" }, "a"),
        member({ name: "L", type: "L" }, "b.js\0"),
        member({ name: "d" }, "b"),
      ]),
    );
    expect(await paths(each)).toEqual(["a.js", "b.js"]);
    // For the tar crate a pax global header was the member that takes a pending long name, so nothing dangles.
    const global = gzipSync(
      tarOf([
        member({ name: "L", type: "L" }, "g.js\0"),
        member({ name: "pax_global_header", type: "g" }, "14 comment=hi\n"),
      ]),
    );
    expect(await paths(global)).toEqual([]);
  });

  test("tar archives that are cut short or damaged are refused", async () => {
    const whole = tarOf([member({ name: "a.js" }, "abc")]);
    const broken = Uint8Array.from(whole);
    broken[0] = 0x62;
    expect(await refusal(gzipSync(broken), 100)).toStartWith(UNREADABLE);
    // A clean end inside entry data produces a short-entry error in tar-stream.
    // The tar crate returned the short entry, and the budget rejected its declared-size mismatch.
    expect(await refusal(gzipSync(whole.subarray(0, 514)), 100)).toStartWith(UNREADABLE);
    // A clean end inside a header block.
    expect(await refusal(gzipSync(whole.subarray(0, 300)), 100)).toStartWith(UNREADABLE);
    // No end-of-archive blocks: the end of the stream ends it.
    expect(await paths(gzipSync(whole.subarray(0, 1024)))).toEqual(["a.js"]);
    const unterminated = gzipSync(whole.subarray(0, 1024));
    unterminated[unterminated.length - 8] = (unterminated[unterminated.length - 8] ?? 0) ^ 0xff;
    expect(await refusal(unterminated, 100)).toStartWith(UNREADABLE);
    // "Plugin tar.gz" rejects a bad gzip trailer CRC, even when the tar is complete.
    // The tar crate stopped at the end-of-archive block and never read the trailer.
    const terminated = gzipSync(whole);
    terminated[terminated.length - 8] = (terminated[terminated.length - 8] ?? 0) ^ 0xff;
    expect(await refusal(terminated, 100)).toStartWith(UNREADABLE);
    // "Plugin tar.gz" reads bytes after the end-of-archive block and refuses non-zero garbage there.
    const junk = new Uint8Array(512);
    junk[0] = 0x7a;
    expect(await refusal(gzipSync(Buffer.concat([whole, junk])), 100)).toStartWith(UNREADABLE);
    const badMethod = Uint8Array.from(gzipSync(whole));
    badMethod[2] = 7;
    expect(await refusal(badMethod, 100)).toStartWith(UNREADABLE);
    expect(await refusal(Uint8Array.of(0x1f, 0x8b, 8), 100)).toStartWith(UNREADABLE);
  });

  test("a huge declared size is refused before anything is decoded", async () => {
    const bomb = gzipSync(Buffer.concat([header({ name: "a.js", size: 8 * 1024 * 1024 }), new Uint8Array(8 * 1024 * 1024)]));
    expect(await refusal(bomb, 1024)).toContain("max_bundle_mb");
    const corruptTail = Uint8Array.from(tgz([["a.js", "a"]]));
    corruptTail.fill(0xff, 30, 40);
    expect(await refusal(corruptTail, 100)).toStartWith("bundle: cannot be read");
    // A stream that decodes far past the budget stops at the budget plus room for headers.
    // "Plugin tar.gz" reads bytes after the end-of-archive block.
    // tar-stream continues through zero blocks. The tar crate stopped at the first two and found an empty bundle.
    const zeros = gzipSync(new Uint8Array(64 * 1024 * 1024));
    expect(await refusal(zeros, 1024)).toBe("bundle: decodes to more than the plugins.max_bundle_mb setting allows");
  });

  test("zip entries: stored, folders, links, methods, sizes and checksums", async () => {
    expect(
      (
        await unpack(
          zip([
            { name: "dist/", data: "", method: 0, mode: 0o040755 },
            { name: "dist/a.js", data: "aa", method: 0 },
            ["dist/b.js", "bb"],
          ]),
          100,
        )
      ).map((f) => [f.path, text(f.bytes)]),
    ).toEqual([
      ["a.js", "aa"],
      ["b.js", "bb"],
    ]);
    expect(await refusal(zip([{ name: "l.js", data: "a.js", mode: 0o120777 }]), 100)).toBe("bundle/l.js: is a symlink");
    expect(await refusal(zip([{ name: "a.js", data: "a", method: 12 }]), 100)).toStartWith(UNREADABLE);
    expect(await refusal(zip([{ name: "a.js", data: "a", flags: 1 }]), 100)).toStartWith(UNREADABLE);
    // An encrypted folder is refused too, as the zip crate did.
    expect(await refusal(zip([{ name: "a/", data: "", flags: 1 }, ["a/b.js", "b"]]), 100)).toStartWith(UNREADABLE);
    expect(await refusal(zip([{ name: "a.js", data: "abc", size: 2 }]), 100)).toStartWith(UNREADABLE);
    // The checksum of what is there matches, so only the size gives it away (yauzl checks sizes).
    expect(await refusal(zip([{ name: "a.js", data: "abc", size: 4 }]), 100)).toStartWith(UNREADABLE);
    expect(await refusal(zip([{ name: "a.js", data: "abc", crc: 1 }]), 100)).toStartWith(UNREADABLE);
    expect(await refusal(zip([{ name: "a.js", data: "abc", crc: crc32("ab") >>> 0, size: 3, method: 0 }]), 100)).toStartWith(UNREADABLE);
    // The zip crate keys entries by name: a repeated name keeps its place and its last entry.
    const twice = await unpack(zip([["a.js", "x"], ["b.js", "y"], ["a.js", "z"]]), 100);
    expect(twice.map((f) => [f.path, text(f.bytes)])).toEqual([
      ["a.js", "z"],
      ["b.js", "y"],
    ]);
    // Release note "Plugin zip": a deflate stream that refers back before its own start is refused (miniz_oxide,
    // behind the zip crate, read zeros there).
    const tooFar = zip([{ name: "z.js", data: new Uint8Array(3), raw: Uint8Array.of(0x03, 0x02, 0x00) }]);
    expect(await refusal(tooFar, 100)).toStartWith(UNREADABLE);
    const cut = zip([["a.js", "a"]]).subarray(0, 40);
    expect(await refusal(cut, 100)).toStartWith(UNREADABLE);
    // Release note "Plugin zip": bytes after the zip are refused (they were read).
    expect(await refusal(Buffer.concat([zip([["a.js", "a"]]), enc.encode("junk")]), 100)).toStartWith(UNREADABLE);
    // A name without the UTF-8 flag is CP437 to yauzl.
    // The zip crate took valid UTF-8 as UTF-8, but the path rule refuses this name either way.
    expect(await refusal(zip([["\u00e9.js", "a"]]), 100)).toStartWith("bundle/\u251c\u2310.js: paths are relative");
  });

  // The Rust tests do not cover these cases.
  // Names reach the path rule as stored, so a backslash is refused; yauzl would turn it into a slash.
  // Folder entries are skipped regardless of their names, as the zip crate skipped them.
  test("zip names reach the path rule as stored", async () => {
    expect(await refusal(zip([["a\\b.js", "x"]]), 100)).toStartWith("bundle/a\\b.js: paths are relative");
    expect(await refusal(zip([["/etc/passwd", "x"]]), 100)).toStartWith("bundle//etc/passwd: paths are relative");
    expect(await refusal(zip([["../a.js", "x"]]), 100)).toStartWith("bundle/../a.js: paths are relative");
    const folders = zip([
      { name: "../", data: "", method: 0 },
      { name: "/x/", data: "", method: 0 },
      { name: "d\\", data: "", method: 0 },
      ["a.js", "x"],
    ]);
    expect(await paths(folders)).toEqual(["a.js"]);
  });

  // Not in the Rust tests: the budget is a `u64` from a stored setting (`plugins.max_bundle_mb` × 2^20), compared
  // exactly beyond 2^53. The declared size is tar-stream's (a double), exact here: 2^53 + 4 is one.
  test("the budget stays exact beyond 2^53", async () => {
    const declared = gzipSync(
      tarOf([member({ name: "PaxHeader", type: "x" }, "25 size=9007199254740996\n"), [header({ name: "a.js", size: 0 })]]),
    );
    const tooBig = "bundle: decodes to more than the plugins.max_bundle_mb setting allows";
    // 2^53 + 3 is 2^53 + 4 as a double, which would let the entry through.
    expect(await refusal(declared, 2n ** 53n + 3n)).toBe(tooBig);
    // Within the budget, the entry is read and the archive ends first.
    expect(await refusal(declared, 2n ** 53n + 4n)).toStartWith(UNREADABLE);
    expect(await refusal(declared, 2n ** 64n - 1n)).toStartWith(UNREADABLE);
    expect((await unpack(tgz([["a.js", "x"]]), 2n ** 64n - 1n)).map((f) => f.path)).toEqual(["a.js"]);
  });
});
