// Zip archives for the tests, through fflate (write) and yauzl (read), as the Rust tests used the `zip` crate's
// `ZipWriter` and `ZipArchive`.

import { zipSync } from "fflate";
import yauzl from "yauzl";

/// The time stamped on every entry; a zip stores it in 2-second steps, so a clock time could differ between archives.
const FIXED_TIME = new Date(Date.UTC(2026, 0, 1));

/// An archive holding `files` uncompressed, in order.
export function zipOf(files: ReadonlyArray<readonly [string, Uint8Array]>): Uint8Array {
  const entries: Record<string, Uint8Array> = {};
  for (const [name, data] of files) {
    if (name in entries) throw new Error(`${name} is in the archive twice`);
    entries[name] = data;
  }
  // A fixed time: two archives of the same files are the same bytes, whenever each is made.
  return zipSync(entries, { level: 0, mtime: FIXED_TIME });
}

/// The contents of entry `name`, found through the central directory (`ZipArchive::by_name`).
export function readZipEntry(archive: Uint8Array, name: string): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(Buffer.from(archive), { lazyEntries: true }, (opened, zip) => {
      if (opened !== null) return reject(opened);
      let found = false;
      zip.on("error", reject);
      zip.on("end", () => {
        if (!found) reject(new Error(`${name} is not in the archive`));
      });
      zip.on("entry", (entry: yauzl.Entry) => {
        if (entry.fileName !== name) return zip.readEntry();
        found = true;
        zip.openReadStream(entry, (failed, stream) => {
          if (failed !== null) return reject(failed);
          const chunks: Buffer[] = [];
          stream.on("data", (chunk: Buffer) => chunks.push(chunk));
          stream.on("error", reject);
          stream.on("end", () => {
            zip.close();
            resolve(new Uint8Array(Buffer.concat(chunks)));
          });
        });
      });
      zip.readEntry();
    });
  });
}
