import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

// The CLI and lib/profile import these core files directly, so they must not pull in the server side
// (hono, postgres, the database layer, state) through any chain of imports.
const CLI_ENTRIES = ["serde/index.ts", "json.ts", "uuid.ts", "net.ts", "toml.ts", "time.ts", "http.ts", "version.ts", "worker.ts"];
const SERVER_ONLY = new Set(["hono", "postgres"]);
const SERVER_FILES = new Set(["db.ts", "state.ts", "hono.ts", "settings.ts", "page.ts", "audit.ts", "testing.ts", "migrate.ts"]);

const here = import.meta.dir;

function importsOf(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const found: string[] = [];
  for (const match of text.matchAll(/^\s*(?:import|export)\s[^;]*?\sfrom\s+"([^"]+)"/gms)) {
    const line = match[0];
    if (/^\s*import\s+type\s/.test(line) || /^\s*export\s+type\s/.test(line)) continue;
    found.push(match[1] ?? "");
  }
  return found;
}

describe("CLI-importable core files", () => {
  for (const entry of CLI_ENTRIES) {
    test(`${entry} reaches no server-only module`, () => {
      const seen = new Set<string>();
      const bad: string[] = [];
      const walk = (file: string): void => {
        if (seen.has(file)) return;
        seen.add(file);
        for (const spec of importsOf(file)) {
          if (spec.startsWith(".")) {
            const target = join(dirname(file), spec);
            const name = relative(here, target);
            if (SERVER_FILES.has(name)) bad.push(`${relative(here, file)} → ${name}`);
            if (existsSync(target)) walk(target);
          } else if (SERVER_ONLY.has(spec.split("/")[0] ?? "")) {
            bad.push(`${relative(here, file)} → ${spec}`);
          }
        }
      };
      walk(join(here, entry));
      expect(bad).toEqual([]);
    });
  }
});
