/**
 * Test helpers read export archives with yauzl and check fields written by `zip` 9.9. They also verify that `unzip`
 * and Python's `zipfile` can read the archive. Deflate streams and compressed sizes may vary. Local headers,
 * central directories, and unpacked bytes must match. Data descriptors are reported so tests can check for them.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";

import yauzl from "yauzl";

/** An entry's local file header. */
export interface LocalHeader {
  versionNeeded: number;
  /** 0x0008 when a data descriptor follows the data */
  flags: number;
  method: number;
  dosTime: number;
  dosDate: number;
  /** Zero when a data descriptor follows */
  crc: number;
  /** Zero when a data descriptor follows */
  compressed: number;
  /** Zero when a data descriptor follows */
  size: number;
  /** The name's raw bytes, hex */
  name: string;
  extraLength: number;
}

/** One entry as the central directory and its local header describe it. */
export interface ZipEntry {
  name: string;
  /** General purpose flags in the central directory: 0x0800 (UTF-8 name) for a non-ASCII name, else 0. */
  flags: number;
  method: number;
  dosTime: number;
  dosDate: number;
  crc: number;
  compressed: number;
  size: number;
  versionMadeBy: number;
  versionNeeded: number;
  externalAttributes: number;
  offset: number;
  /** Where the next entry (or the central directory) starts: after the data and any data descriptor */
  next: number;
  /** Whether a data descriptor follows the data (local flag 0x0008, local CRC and sizes zero) */
  descriptor: boolean;
  local: LocalHeader;
  /** The unpacked bytes. */
  data: Uint8Array;
}

/** What every entry of an export zip carries, as the Rust writer sets it. */
export const RUST_ENTRY = {
  method: 8,
  dosTime: 0,
  /** 1980-01-01 */
  dosDate: 0x0021,
  versionMadeBy: 0x0314,
  versionNeeded: 20,
  /** `-rw-r--r--` regular file */
  externalAttributes: 0o100644 * 0x10000,
  /** CRC-32 and sizes sit in the local header */
  descriptor: false,
} as const;

const DESCRIPTOR_FLAG = 0x0008;
const DESCRIPTOR_SIG = 0x08074b50;

function fail(message: string): never {
  throw new Error(`bad zip: ${message}`);
}

/**
 * Reads `bytes` with yauzl. Requires entries back to back from offset 0, with no extra fields or comments. Local
 * headers must match the central directory, or the data descriptor must match both. The central directory must
 * follow the last entry, and the end record must follow it. Throws on structural, CRC, or size mismatches.
 */
export async function readZip(bytes: Uint8Array): Promise<ZipEntry[]> {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let zip: yauzl.ZipFile;
  try {
    zip = await yauzl.fromBufferPromise(buf, { lazyEntries: true, autoClose: false });
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  if (zip.comment !== "") fail("archive comment");
  let local = 0;
  // With no archive comment the end record is the last 22 bytes: where the central directory starts and its size.
  const endRecord = buf.length - 22;
  const cdStart = buf.readUInt32LE(endRecord + 16);
  if (cdStart + buf.readUInt32LE(endRecord + 12) !== endRecord) fail("central directory does not end at the end record");
  const entries: ZipEntry[] = [];
  try {
    for await (const e of zip.eachEntry()) {
      if (e.extraFieldLength !== 0) fail(`central extra field on ${e.fileName}`);
      if (e.fileCommentLength !== 0) fail(`central comment on ${e.fileName}`);
      if (e.internalFileAttributes !== 0) fail(`internal attributes on ${e.fileName}`);
      const ascii = e.fileNameRaw.every((b) => b < 0x80);
      if (e.generalPurposeBitFlag !== (ascii ? 0 : 0x0800)) fail(`flags ${e.generalPurposeBitFlag} on ${e.fileName}`);
      if (e.relativeOffsetOfLocalHeader !== local) fail(`entry ${e.fileName} is not packed after the previous one`);
      const h = await zip.readLocalFileHeaderPromise(e);
      const descriptor = (h.generalPurposeBitFlag & DESCRIPTOR_FLAG) !== 0;
      const sums: [number, number, number] = descriptor ? [0, 0, 0] : [e.crc32, e.compressedSize, e.uncompressedSize];
      const same: [string, number, number][] = [
        ["version needed", h.versionNeededToExtract, e.versionNeededToExtract],
        ["flags", h.generalPurposeBitFlag, e.generalPurposeBitFlag | (descriptor ? DESCRIPTOR_FLAG : 0)],
        ["method", h.compressionMethod, e.compressionMethod],
        ["time", h.lastModFileTime, e.lastModFileTime],
        ["date", h.lastModFileDate, e.lastModFileDate],
        ["crc", h.crc32, sums[0]],
        ["compressed size", h.compressedSize, sums[1]],
        ["size", h.uncompressedSize, sums[2]],
        ["extra length", h.extraFieldLength, 0],
      ];
      for (const [what, got, want] of same) {
        if (got !== want) fail(`local ${what} of ${e.fileName}: ${got} != ${want}`);
      }
      if (!h.fileName.equals(e.fileNameRaw)) fail(`local name of ${e.fileName}`);
      let next = h.fileDataStart + e.compressedSize;
      if (descriptor) {
        const d = [DESCRIPTOR_SIG, e.crc32, e.compressedSize, e.uncompressedSize];
        if (d.some((want, i) => buf.readUInt32LE(next + 4 * i) !== want)) fail(`data descriptor of ${e.fileName}`);
        next += 16;
      }
      const data = new Uint8Array(await buffer(await zip.openReadStreamPromise(e)));
      if ((Bun.hash.crc32(data) >>> 0) !== e.crc32) fail(`crc of ${e.fileName}`);
      entries.push({
        name: e.fileName,
        flags: e.generalPurposeBitFlag,
        method: e.compressionMethod,
        dosTime: e.lastModFileTime,
        dosDate: e.lastModFileDate,
        crc: e.crc32,
        compressed: e.compressedSize,
        size: e.uncompressedSize,
        versionMadeBy: e.versionMadeBy,
        versionNeeded: e.versionNeededToExtract,
        externalAttributes: e.externalFileAttributes,
        offset: e.relativeOffsetOfLocalHeader,
        next,
        descriptor,
        local: {
          versionNeeded: h.versionNeededToExtract,
          flags: h.generalPurposeBitFlag,
          method: h.compressionMethod,
          dosTime: h.lastModFileTime,
          dosDate: h.lastModFileDate,
          crc: h.crc32,
          compressed: h.compressedSize,
          size: h.uncompressedSize,
          name: h.fileName.toString("hex"),
          extraLength: h.extraFieldLength,
        },
        data,
      });
      local = next;
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("bad zip: ")) throw error;
    fail(error instanceof Error ? error.message : String(error));
  } finally {
    zip.close();
  }
  if (local !== cdStart) fail("bytes between the last entry and the central directory");
  return entries;
}

/**
 * Returns entry metadata and unpacked bytes for archive comparisons. Omits compressed streams, compressed sizes,
 * and offsets that depend on stream length.
 */
export function structure(entries: readonly ZipEntry[]): unknown[] {
  return entries.map((e) => ({
    name: e.name,
    flags: e.flags,
    method: e.method,
    dosTime: e.dosTime,
    dosDate: e.dosDate,
    crc: e.crc,
    size: e.size,
    versionMadeBy: e.versionMadeBy,
    versionNeeded: e.versionNeeded,
    externalAttributes: e.externalAttributes,
    descriptor: e.descriptor,
    local: { ...e.local, compressed: null },
    text: Buffer.from(e.data).toString("hex"),
  }));
}

const PY_LIST = `
import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    bad = z.testzip()
    out = [{"name": i.filename, "date_time": list(i.date_time), "mode": i.external_attr >> 16,
            "create_system": i.create_system, "flag_bits": i.flag_bits, "compress_type": i.compress_type,
            "file_size": i.file_size, "crc": i.CRC} for i in z.infolist()]
print(json.dumps({"bad": bad, "entries": out}))
`;

/** What Python's `zipfile` reads from the archive. */
export interface PythonView {
  bad: string | null;
  entries: {
    name: string;
    date_time: number[];
    mode: number;
    create_system: number;
    flag_bits: number;
    compress_type: number;
    file_size: number;
    crc: number;
  }[];
}

function run(argv: string[]): string {
  const done = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe", timeout: 120_000 });
  if (done.exitCode !== 0) {
    throw new Error(`${argv.join(" ")} failed (${done.exitCode}): ${done.stderr.toString()}${done.stdout.toString()}`);
  }
  return done.stdout.toString();
}

/**
 * Opens `bytes` with `unzip -t` and `python3 -m zipfile -t`. Both installed tools must pass, and at least one must
 * be available. Returns Python's view of every entry.
 */
export function checkWithTools(bytes: Uint8Array): PythonView | null {
  const dir = mkdtempSync(join(tmpdir(), "omz-zip-"));
  try {
    const file = join(dir, "export.zip");
    writeFileSync(file, bytes);
    const unzip = Bun.which("unzip");
    const python = Bun.which("python3");
    if (unzip === null && python === null) {
      throw new Error("neither unzip nor python3 is installed to check the zip");
    }
    if (unzip !== null) {
      run([unzip, "-tq", file]);
    }
    if (python === null) {
      return null;
    }
    run([python, "-m", "zipfile", "-t", file]);
    return JSON.parse(run([python, "-c", PY_LIST, file])) as PythonView;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Checks that Python's view of each entry is what the Rust writer records (1980-01-01 00:00, 0644, unix, deflate). */
export function expectRustView(view: PythonView | null, entries: readonly ZipEntry[]): void {
  if (view === null) {
    return;
  }
  if (view.bad !== null) fail(`python testzip: ${view.bad}`);
  if (view.entries.length !== entries.length) fail("python sees a different entry count");
  view.entries.forEach((got, i) => {
    const want = entries[i] as ZipEntry;
    const same =
      got.name === want.name &&
      JSON.stringify(got.date_time) === JSON.stringify([1980, 1, 1, 0, 0, 0]) &&
      got.mode === 0o100644 &&
      got.create_system === 3 &&
      got.flag_bits === want.flags &&
      got.compress_type === 8 &&
      got.file_size === want.size &&
      got.crc === want.crc;
    if (!same) fail(`python reads entry ${i} as ${JSON.stringify(got)}`);
  });
}
