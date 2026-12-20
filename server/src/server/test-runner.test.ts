import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { discoverGroups } from "../../build/test.ts";

describe("the test runner", () => {
  test("one group per crate-like path that has tests, in a stable order", () => {
    const src = mkdtempSync(join(tmpdir(), "omz-runner-"));
    try {
      const file = (path: string): void => {
        mkdirSync(join(src, path, ".."), { recursive: true });
        writeFileSync(join(src, path), "");
      };
      file("core/a.test.ts");
      file("core/serde/b.test.ts");
      file("server/c.ts");
      file("lib/update/d.test.ts");
      file("lib/empty/e.ts");
      file("modules/docs/f/g.test.ts");
      file("modules/mcp/h.test.ts");
      file("main.test.ts");
      const repo = join(src, "repo");
      const build = join(src, "build");
      expect(discoverGroups(src, repo, build).map((group) => group.name)).toEqual(["core", "lib/update", "docs", "mcp", "main"]);
      file("build/i.test.ts");
      expect(discoverGroups(src, repo, build).map((group) => group.name)).toEqual(["core", "build", "lib/update", "docs", "mcp", "main"]);
      mkdirSync(join(repo, "tests", "parity"), { recursive: true });
      writeFileSync(join(repo, "tests", "parity", "check.test.ts"), "");
      const groups = discoverGroups(src, repo, build);
      expect(groups.at(-1)).toEqual({ name: "parity", path: "tests/parity", cwd: repo });
    } finally {
      rmSync(src, { recursive: true, force: true });
    }
  });
});
