import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { dirName, Layout, type Loose } from "./layout.ts";

const dirs: string[] = [];

function tempdir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omz-layout-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

function release(at: string, binary: string): string {
  mkdirSync(join(at, "web"), { recursive: true });
  writeFileSync(join(at, "omzero"), binary);
  writeFileSync(join(at, "web/index.html"), binary);
  return at;
}

describe("layout", () => {
  test("the layout is found from the executable it runs", () => {
    expect(Layout.ofExe("/opt/omz/versions/0.2.4+1a2b3c4d/omzero")).toEqual(new Layout("/opt/omz"));
    expect(Layout.ofExe("/usr/local/bin/omzero")).toBeUndefined();
    expect(Layout.ofExe("/opt/omz/versions/0.2.4/omzero-tui")).toBeUndefined();
    expect(Layout.standard().current()).toBe("/usr/local/lib/omegastar-zero/current");
    expect(dirName("0.2.4", bytes(""))).toBe("0.2.4+e3b0c442");
  });

  test("switching moves current and keeps the one before as previous", async () => {
    const dir = tempdir();
    const layout = new Layout(dir);
    const one = await layout.adoptRelease(release(join(dir, "u1"), "v1"), "0.2.4");
    expect(one).toBe(join(layout.versions(), dirName("0.2.4", bytes("v1"))));
    expect(existsSync(join(dir, "u1"))).toBe(false);
    expect(layout.currentDir()).toBeUndefined();
    layout.switch(one);
    expect(layout.currentDir()).toBe(one);
    expect(layout.previousDir()).toBeUndefined();
    expect(readlinkSync(layout.current())).toBe(join("versions", dirName("0.2.4", bytes("v1"))));
    const two = await layout.adoptRelease(release(join(dir, "u2"), "v2"), "0.2.5");
    layout.switch(two);
    expect(layout.currentDir()).toBe(two);
    expect(layout.previousDir()).toBe(one);
    layout.switch(two);
    // switching to current keeps previous
    expect(layout.previousDir()).toBe(one);
    const again = await layout.adoptRelease(release(join(dir, "u3"), "v2"), "0.2.5");
    // the same release is not laid out twice
    expect(again).toBe(two);
    expect(existsSync(join(dir, "u3"))).toBe(false);
    const three = await layout.adoptRelease(release(join(dir, "u4"), "v3"), "0.2.6");
    layout.switch(three);
    mkdirSync(join(layout.staging(), "left"), { recursive: true });
    const gone = await layout.pruneReleases();
    expect(gone).toEqual([one]);
    expect(existsSync(layout.staging())).toBe(false);
    expect(layout.previousDir()).toBe(two);
  });

  test("links replace old files and directories and follow current", async () => {
    const dir = tempdir();
    const layout = new Layout(join(dir, "lib"));
    const bin = join(dir, "bin/omzero");
    const web = join(dir, "share/web");
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(bin, "old binary");
    mkdirSync(join(web, "assets"), { recursive: true });
    writeFileSync(join(web, "index.html"), "old web");
    const tui = join(dir, "bin/omzero-tui");
    const loose: Loose = { binary: bin, tui, web };
    const one = await layout.copyInRelease("0.2.3", loose);
    expect(readFileSync(join(one, "omzero"), "utf8")).toBe("old binary");
    expect(readFileSync(join(one, "web/index.html"), "utf8")).toBe("old web");
    expect(existsSync(join(one, "omzero-tui"))).toBe(false);
    // The installer lays out the release it runs, which takes its sockets from the store: the drop-in's mark.
    expect(existsSync(join(one, "omz-listen-store"))).toBe(true);
    const mode = statSync(join(one, "omzero")).mode;
    expect(mode & 0o777).toBe(0o755);
    layout.switch(one);
    expect(await layout.linkToCurrent(bin, "omzero")).toBe(true);
    expect(await layout.linkToCurrent(web, "web")).toBe(true);
    expect(await layout.linkToCurrent(bin, "omzero")).toBe(false);
    expect(readFileSync(bin, "utf8")).toBe("old binary");
    expect(readFileSync(join(web, "index.html"), "utf8")).toBe("old web");
    const two = await layout.adoptRelease(release(join(dir, "u2"), "new"), "0.2.4");
    layout.switch(two);
    expect(readFileSync(bin, "utf8")).toBe("new");
    expect(readFileSync(join(web, "index.html"), "utf8")).toBe("new");
    const leftovers = readdirSync(join(dir, "share"));
    // no old web directory is left behind
    expect(leftovers.length).toBe(1);
    const missing = join(dir, "missing");
    const none: Loose = { binary: missing, tui: undefined, web: undefined };
    await expect(layout.copyInRelease("0.2.5", none)).rejects.toThrow();
    expect(existsSync(join(layout.staging(), `copy-${process.pid}-0.2.5`))).toBe(false);
  });

  // Not in the Rust tests: modes of a copied tree, and links outside the root stay absolute.
  test("copied web files are 0644 in 0755 directories and a release outside the root is linked absolutely", async () => {
    const dir = tempdir();
    const layout = new Layout(join(dir, "lib"));
    const bin = join(dir, "omzero");
    writeFileSync(bin, "b");
    const web = join(dir, "web");
    mkdirSync(join(web, "assets"), { recursive: true });
    writeFileSync(join(web, "assets/app.js"), "js");
    const one = await layout.copyInRelease("0.2.3", { binary: bin, web });
    expect(statSync(join(one, "web/assets/app.js")).mode & 0o777).toBe(0o644);
    expect(statSync(join(one, "web/assets")).mode & 0o777).toBe(0o755);
    expect(one).toBe(join(dir, "lib/versions", dirName("0.2.3", bytes("b"))));
    layout.switch(one);
    const outside = release(join(dir, "elsewhere"), "x");
    layout.switch(outside);
    expect(readlinkSync(layout.current())).toBe(outside);
    expect(layout.currentDir()).toBe(outside);
    expect(layout.previousDir()).toBe(one);
  });
});
