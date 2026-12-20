import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SERVER = join(import.meta.dir, "..");

describe("the test timeout", () => {
  test("bunfig.toml names no timeout, since bun does not read one from it", async () => {
    const parsed = Bun.TOML.parse(await Bun.file(join(SERVER, "bunfig.toml")).text()) as { test?: Record<string, unknown> };
    expect(parsed.test?.["timeout"]).toBeUndefined();
  });

  test("bun ignores a timeout in bunfig.toml: a test longer than it still passes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-bunfig-"));
    try {
      writeFileSync(join(dir, "bunfig.toml"), "[test]\ntimeout = 50\n");
      writeFileSync(join(dir, "slow.test.ts"), 'import { test } from "bun:test";\ntest("slow", async () => { await Bun.sleep(300); });\n');
      const child = Bun.spawn([process.execPath, "test", "slow.test.ts"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect(err).toContain("1 pass");
      expect(code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
