//! The release tarballs `package.ts` packs must pass the server's own unpacker (`src/lib/update/unpack.ts`).
//! It keeps v0.2.5's rules: only regular files and directories, and `omzero` at the top.
//! Servers refuse any other archive.
//! So a symlink in the web app (`app/public`) must never reach a tarball unnoticed, or every in-app update stops.

import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { UpdateError } from "../src/lib/update/errors.ts";
import { BINARY, unpackArchive } from "../src/lib/update/unpack.ts";
import { TARGETS } from "./compile.ts";
import { pack } from "./package.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const INDEX = "<!doctype html><title>Omegastar Zero</title>\n";
const SCRIPT = "console.log('app');\n";

/// How the release workflow hands over the web app: the tarball `scripts/web-build.sh` makes, or a directory.
type WebForm = "tarball" | "directory";

interface Fixture {
  root: string;
  out: string;
}

function run(cmd: string[]): string {
  const out = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  if (out.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed: ${out.stderr.toString()}`);
  return out.stdout.toString();
}

/// The entries `tar -tvzf` lists with a type other than a regular file (`-`) or a directory (`d`): what the release
/// workflow refuses after it packs the tarballs.
function notFilesOrDirs(archive: string): string[] {
  return run(["tar", "-tvzf", archive])
    .split("\n")
    .filter((line) => line !== "" && !/^[-d]/.test(line));
}

/// Fake inputs packed by `pack`, the way the workflow's `Assemble assets` step runs it.
/// They are a bin dir with an `omzero` per target, a web app, and a TUI dir as the `tui` job leaves it.
function packed(web: WebForm, link: boolean): Fixture {
  const root = mkdtempSync(join(tmpdir(), "omz-package-"));
  dirs.push(root);
  const binDir = join(root, "artifacts");
  for (const target of TARGETS) {
    const dir = join(binDir, `bin-${target.triple}`);
    mkdirSync(dir, { recursive: true });
    // An artifact download loses the execute bit; the tarball must still carry an executable omzero.
    writeFileSync(join(dir, "omzero"), `omzero for ${target.triple}\n`, { mode: 0o644 });
  }
  const app = join(root, "dist", "web");
  mkdirSync(join(app, "assets"), { recursive: true });
  writeFileSync(join(app, "index.html"), INDEX);
  writeFileSync(join(app, "assets", "app.js"), SCRIPT);
  if (link) symlinkSync("index.html", join(app, "alias.html"));
  let webPath = app;
  if (web === "tarball") {
    webPath = join(root, "dist", "omegastar-zero-web.tar.gz");
    run(["tar", "-czf", webPath, "-C", join(root, "dist"), "web"]);
  }
  const tui = join(root, "tui");
  mkdirSync(tui);
  for (const target of TARGETS.filter((each) => each.platform === "linux")) {
    writeFileSync(join(tui, `omzero-tui-${target.triple}`), `omzero-tui for ${target.triple}\n`, { mode: 0o644 });
  }
  const out = join(root, "release");
  const written = pack({ binDir, web: webPath, tui, out });
  expect(written.map((path) => path.slice(out.length + 1)).toSorted()).toEqual(
    TARGETS.map((target) => `omzero-${target.triple}.tar.gz`).toSorted(),
  );
  return { root, out };
}

async function archiveError(unpack: () => Promise<unknown>): Promise<UpdateError> {
  try {
    await unpack();
  } catch (error) {
    if (error instanceof UpdateError) return error;
    throw error;
  }
  throw new Error("expected the unpacker to refuse the archive");
}

const FORMS: WebForm[] = ["tarball", "directory"];

describe("release tarballs", () => {
  test.each(FORMS)("every tarball passes the server's unpacker with omzero at the top (web app as a %s)", async (web) => {
    const { root, out } = packed(web, false);
    for (const target of TARGETS) {
      const dir = join(root, "unpacked", target.triple);
      const archive = join(out, `omzero-${target.triple}.tar.gz`);
      expect(notFilesOrDirs(archive)).toEqual([]);
      await unpackArchive(archive, dir);
      const linux = target.platform === "linux";
      expect(readdirSync(dir).toSorted()).toEqual(linux ? [BINARY, "omzero-tui", "web"] : [BINARY]);
      expect(lstatSync(join(dir, BINARY)).isFile()).toBe(true);
      expect(readFileSync(join(dir, BINARY), "utf8")).toBe(`omzero for ${target.triple}\n`);
      if (!linux) continue;
      expect(readFileSync(join(dir, "web", "index.html"), "utf8")).toBe(INDEX);
      expect(readFileSync(join(dir, "web", "assets", "app.js"), "utf8")).toBe(SCRIPT);
      expect(readFileSync(join(dir, "omzero-tui"), "utf8")).toBe(`omzero-tui for ${target.triple}\n`);
      expect(lstatSync(join(dir, "omzero-tui")).mode & 0o777).toBe(0o755);
    }
  });

  test.each(FORMS)("a symlink in the web app fails the unpacker on every Linux tarball (web app as a %s)", async (web) => {
    const { root, out } = packed(web, true);
    for (const target of TARGETS) {
      const archive = join(out, `omzero-${target.triple}.tar.gz`);
      const dir = join(root, "unpacked", target.triple);
      if (target.platform !== "linux") {
        // The macOS tarball holds only omzero, so the web app's link never reaches it.
        await unpackArchive(archive, dir);
        expect(readdirSync(dir)).toEqual([BINARY]);
        expect(notFilesOrDirs(archive)).toEqual([]);
        continue;
      }
      const odd = notFilesOrDirs(archive);
      expect(odd).toHaveLength(1);
      expect(odd[0]).toStartWith("l");
      expect(odd[0]).toContain("web/alias.html");
      const error = await archiveError(() => unpackArchive(archive, dir));
      expect(error.variant.kind).toBe("Archive");
    }
  });
});
