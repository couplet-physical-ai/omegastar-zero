import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { main } from "../src/cli.mjs";
import {
  fill,
  insertLine,
  isPluginId,
  migrationBlocks,
  nameProblem,
  nextBlock,
  parseArgs,
  serverEdits,
  titleOf,
} from "../src/scaffold.mjs";

const REPO = join(import.meta.dir, "..", "..", "..");
const SHARED = ["AGENTS.md", "server/src/server/modules.ts", "app/src/modules/registry.ts"];
const MARKS = [...SHARED, "server/src/core/index.ts"];
const MODULE = "server/src/modules/widgets";

const dirs = [];
function temp() {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "create-module-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A copy of the repository's shared files, enough for a server module scaffold. */
function fakeRepo() {
  const dir = temp();
  for (const file of MARKS) {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    cpSync(join(REPO, file), join(dir, file));
  }
  return dir;
}

/** Adds `server/src/modules/<id>/migrations/<file>` to a fake checkout. */
function migration(repo, id, file) {
  const dir = join(repo, "server/src/modules", id, "migrations");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), "SELECT 1;\n");
}

function files(dir, base = dir) {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? files(path, base) : [path.slice(base.length + 1)];
  });
}

function run(args) {
  const out = [];
  const err = [];
  const code = main(args, (line) => out.push(line), (line) => err.push(line));
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const read = (repo, file) => readFileSync(join(repo, file), "utf8");

describe("arguments and names", () => {
  test("flags take values inline or next, switches take none", () => {
    expect(parseArgs(["widgets", "--kind", "server", "--title=To do", "--no-edit"])).toEqual({
      words: ["widgets"],
      flags: { kind: "server", title: "To do", "no-edit": true },
    });
    expect(() => parseArgs(["x", "--kind"])).toThrow("--kind needs a value");
  });

  test("names follow each kind's rule", () => {
    expect(nameProblem("server", "widgets")).toBeNull();
    expect(nameProblem("server", "t")).not.toBeNull();
    expect(nameProblem("server", "my-widgets")).not.toBeNull();
    expect(nameProblem("server", "Widgets")).not.toBeNull();
    expect(nameProblem("plugin", "task-board")).toBeNull();
    expect(nameProblem("plugin", "Board")).not.toBeNull();
    expect(nameProblem("config", "assets")).toBeNull();
    expect(nameProblem("config", "a".repeat(31))).not.toBeNull();
    expect(nameProblem("config", "")).toBe("give a name");
    expect(isPluginId("local.board")).toBe(true);
    expect(isPluginId("board")).toBe(false);
    expect(titleOf("asset-tracker")).toBe("Asset Tracker");
  });

  test("placeholders are filled longest first", () => {
    expect(fill("__BLOCK_____ID__.sql __BLOCK_END__ m__BLOCK__", { ID: "widgets", BLOCK: "10000", BLOCK_END: "10999" })).toBe(
      "10000_widgets.sql 10999 m10000",
    );
  });
});

describe("migration blocks", () => {
  const table = "| Range | Owner |\n|---|---|\n| 9000 to 9999 | `omz-setup` |\n| 10000 to 19999 | Added modules |\n";

  test("the first free block of 1000 from 10000 on", () => {
    expect(nextBlock(table)).toBe(10000);
    expect(nextBlock(`${table}| 10000 to 10999 | \`omz-a\` |\n| 12000 to 12999 | \`omz-c\` |\n`)).toBe(11000);
  });

  test("blocks with migrations count as taken, even without a row in the table", () => {
    expect(nextBlock(table, [10000, 11000])).toBe(12000);
    const repo = temp();
    expect(migrationBlocks(repo)).toEqual([]);
    migration(repo, "alpha", "10000_alpha.sql");
    migration(repo, "alpha", "10001_more.sql");
    migration(repo, "beta", "11500_beta.sql");
    migration(repo, "beta", "index.ts");
    mkdirSync(join(repo, "server/src/modules/gamma"), { recursive: true });
    expect(migrationBlocks(repo)).toEqual([10000, 11000]);
  });

  test("no block left is an error", () => {
    const full = Array.from({ length: 10 }, (_, i) => `| ${10000 + i * 1000} to ${10999 + i * 1000} | x |`).join("\n");
    expect(() => nextBlock(full)).toThrow("every migration block");
  });
});

describe("line inserts", () => {
  test("after the last match, before a marker, once only", () => {
    const text = "a = 1\nomz-x = 1\nomz-y = 1\nz = 1";
    const out = insertLine(text, "omz-new = 1", { after: /^omz-/ });
    expect(out).toBe("a = 1\nomz-x = 1\nomz-y = 1\nomz-new = 1\nz = 1");
    expect(insertLine(out, "omz-new = 1", { after: /^omz-/ })).toBe(out);
    expect(insertLine("| 1 |\n| end |", "| 2 |", { before: /end/, after: /^\|/ })).toBe("| 1 |\n| 2 |\n| end |");
    expect(insertLine("nothing here", "x", { after: /^omz-/ })).toBeNull();
  });

  test("the module list takes the first module after its own import and return", () => {
    const empty = [
      'import type { ModuleSpec } from "../core/index.ts";',
      '// import { spec as setupSpec } from "../modules/setup/index.ts";',
      "",
      "export function all(): ModuleSpec[] {",
      "  return [",
      "    // setupSpec(),",
      "  ];",
      "}",
    ].join("\n");
    const [imports, entry] = serverEdits("widgets", "Widgets", 18000);
    const out = insertLine(insertLine(empty, imports.line, imports), entry.line, entry);
    expect(out.split("\n")).toEqual([
      'import type { ModuleSpec } from "../core/index.ts";',
      'import { spec as widgetsSpec } from "../modules/widgets/index.ts";',
      '// import { spec as setupSpec } from "../modules/setup/index.ts";',
      "",
      "export function all(): ModuleSpec[] {",
      "  return [",
      "    widgetsSpec(),",
      "    // setupSpec(),",
      "  ];",
      "}",
    ]);
  });
});

describe("server", () => {
  test("creates the module and the page and registers both", () => {
    const repo = fakeRepo();
    const agentsBefore = read(repo, "AGENTS.md");
    const block = nextBlock(agentsBefore, migrationBlocks(repo));
    const result = run(["widgets", "--kind", "server", "--repo", repo]);
    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(result.out).not.toContain("Make these one-line edits yourself");
    expect(result.out).toContain("bun test src/modules/widgets");
    expect(files(join(repo, MODULE)).sort()).toEqual([
      "index.ts",
      `migrations/${block}_widgets.sql`,
      "migrations/index.ts",
      "model.ts",
      "openapi.ts",
      "routes.ts",
      "widgets.test.ts",
    ]);
    const module = (file) => read(repo, `${MODULE}/${file}`);
    expect(module("index.ts")).toContain('id: ID,\n    name: "Widgets",');
    expect(module("index.ts")).toContain(`versions ${block} to ${block + 999}`);
    expect(module("migrations/index.ts")).toContain(
      `import m${block} from "./${block}_widgets.sql" with { type: "text" };`,
    );
    expect(module("migrations/index.ts")).toContain(`Migrator.fromFiles({ "${block}_widgets.sql": m${block} })`);
    expect(module(`migrations/${block}_widgets.sql`)).toContain("CREATE TABLE omz.widgets_items");
    expect(module("routes.ts")).toContain('export const WRITE = "widgets:write";');
    expect(module("widgets.test.ts")).toContain('describe("widgets", () => {');

    // Every operation in openapi.ts is a route in routes.ts, and the other way round.
    const operations = [
      ...module("openapi.ts").matchAll(/method: "(\w+)",\n\s+path: "([^"]+)",[\s\S]*?operationId: "([^"]+)"/g),
    ].map(([, method, path, id]) => [`${method.toUpperCase()} ${path}`, id]);
    const served = [...module("routes.ts").matchAll(/app\.(get|post|put|patch|delete)\("([^"]+)"/g)].map(
      ([, method, path]) => `${method.toUpperCase()} ${path.replace(/:(\w+)/g, "{$1}")}`,
    );
    expect(served.sort()).toEqual(operations.map(([route]) => route).sort());
    expect(operations.map(([, id]) => id).sort()).toEqual([
      "widgets.create",
      "widgets.delete",
      "widgets.get",
      "widgets.list",
      "widgets.update",
    ]);

    const page = read(repo, "app/src/modules/widgets/index.tsx");
    expect(page).toContain("export default function WidgetsPage()");
    for (const file of [...files(join(repo, MODULE)).map((f) => `${MODULE}/${f}`), "app/src/modules/widgets/index.tsx"]) {
      expect(read(repo, file)).not.toMatch(/__[A-Z_]+__/);
    }
    for (const edit of serverEdits("widgets", "Widgets", block)) {
      expect(read(repo, edit.file).split("\n").filter((l) => l === edit.line)).toHaveLength(1);
    }
    const modules = read(repo, "server/src/server/modules.ts");
    expect(modules).toMatch(/^import \{ spec as widgetsSpec \} from "\.\.\/modules\/widgets\/index\.ts";$/m);
    expect(modules).toMatch(/widgetsSpec\(\),\n(\s*\/\/.*\n)*\s*\];/);
    const marker = agentsBefore.split("\n").find((l) => /^\|\s*\d+ to 19999\s*\|/.test(l));
    expect(read(repo, "AGENTS.md")).toContain(`| ${block} to ${block + 999} | \`widgets\` |\n${marker}`);
  });

  test("the next module takes the next block", () => {
    const repo = fakeRepo();
    expect(run(["widgets", "--kind", "server", "--repo", repo]).code).toBe(0);
    const first = migrationBlocks(repo).at(-1);
    expect(run(["gadgets", "--kind", "server", "--repo", repo]).code).toBe(0);
    expect(existsSync(join(repo, `server/src/modules/gadgets/migrations/${first + 1000}_gadgets.sql`))).toBe(true);
  });

  test("a second scaffold of the same id stops before writing", () => {
    const repo = fakeRepo();
    expect(run(["widgets", "--kind", "server", "--repo", repo]).code).toBe(0);
    const again = run(["widgets", "--kind", "server", "--repo", repo]);
    expect(again.code).toBe(2);
    expect(again.err).toContain("exists already");
  });

  test("--no-edit prints the registrations instead", () => {
    const repo = fakeRepo();
    const before = SHARED.map((file) => read(repo, file));
    const result = run(["notes", "--kind", "server", "--repo", repo, "--no-edit", "--block", "19000"]);
    expect(result.code).toBe(0);
    expect(SHARED.map((file) => read(repo, file))).toEqual(before);
    expect(result.out).toContain("Make these one-line edits yourself");
    expect(result.out).toContain('import { spec as notesSpec } from "../modules/notes/index.ts";');
    expect(result.out).toContain("notesSpec(),");
    expect(result.out).toContain('{ id: "notes", name: "Notes", path: "/notes", page: lazy(() => import("./notes")) },');
    expect(result.out).toContain("| 19000 to 19999 | `notes` |");
    expect(existsSync(join(repo, "server/src/modules/notes/migrations/19000_notes.sql"))).toBe(true);
  });

  test("--dry-run writes nothing", () => {
    const repo = fakeRepo();
    const result = run(["notes", "--kind", "server", "--repo", repo, "--dry-run"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("would create server/src/modules/notes");
    expect(existsSync(join(repo, "server/src/modules/notes"))).toBe(false);
    expect(existsSync(join(repo, "app/src/modules/notes"))).toBe(false);
  });

  test("a taken or malformed block is refused", () => {
    const repo = fakeRepo();
    migration(repo, "alpha", "19000_alpha.sql");
    expect(run(["notes", "--kind", "server", "--repo", repo, "--block", "19000"]).err).toContain("19000 is taken already");
    expect(run(["notes", "--kind", "server", "--repo", repo, "--block", "12000"]).err).toContain("12000 is taken already");
    expect(run(["notes", "--kind", "server", "--repo", repo, "--block", "18500"]).err).toContain("--block is a multiple of 1000");
    expect(existsSync(join(repo, "server/src/modules/notes"))).toBe(false);
  });

  test("a title that would break the generated strings is refused", () => {
    const repo = fakeRepo();
    for (const title of ['Say "hi"', "a\\b", "{x}", "a\nb", "a*/b", ""]) {
      const result = run(["notes", "--kind", "server", "--repo", repo, `--title=${title}`]);
      expect(result.code, JSON.stringify(title)).toBe(2);
      expect(result.err).toContain("--title is 1 to 80 characters");
    }
    expect(run(["notes", "--kind", "server", "--repo", repo, "--title", "Notes & Lists"]).code).toBe(0);
    expect(read(repo, "server/src/modules/notes/index.ts")).toContain('name: "Notes & Lists",');
  });

  test("an unknown kind writes nothing", () => {
    const repo = fakeRepo();
    const result = run(["widgets", "--kind", "go", "--repo", repo]);
    expect(result.code).toBe(2);
    expect(result.err).toContain("--kind is one of server, plugin, config");
    expect(existsSync(join(repo, MODULE))).toBe(false);
  });

  test("outside a checkout it says so", () => {
    const result = run(["widgets", "--kind", "server", "--repo", temp()]);
    expect(result.code).toBe(2);
    expect(result.err).toContain("is not an Omegastar Zero checkout");
  });
});

describe("plugin and config", () => {
  test("a plugin project with its manifest and config API", () => {
    const dir = join(temp(), "board");
    const result = run(["board", "--kind", "plugin", "--dir", dir, "--id", "acme.board", "--sdk", "file:/sdk"]);
    expect(result.code).toBe(0);
    expect(files(dir).sort()).toEqual([
      ".gitignore",
      "README.md",
      "apis/board-notes.json",
      "omegastar-plugin.json",
      "package.json",
      "src/Page.tsx",
      "tsconfig.json",
      "vite.config.ts",
    ]);
    const manifest = JSON.parse(readFileSync(join(dir, "omegastar-plugin.json"), "utf8"));
    expect(manifest.remote).toEqual({ name: "acme_board", entry: "remoteEntry.js" });
    expect(manifest.contributes.pages[0].component).toBe("./Page");
    expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).devDependencies["@omegastar-zero/sdk"]).toBe("file:/sdk");
    expect(JSON.parse(readFileSync(join(dir, "apis/board-notes.json"), "utf8")).slug).toBe("board-notes");
    for (const file of files(dir)) expect(readFileSync(join(dir, file), "utf8")).not.toMatch(/__[A-Z_]+__/);
  });

  test("a bad plugin id is refused", () => {
    const result = run(["board", "--kind", "plugin", "--dir", join(temp(), "b"), "--id", "board"]);
    expect(result.code).toBe(2);
    expect(result.err).toContain("is not a plugin id");
  });

  test("a config spec and the command that creates it", () => {
    const out = join(temp(), "assets.json");
    const result = run(["assets", "--kind", "config", "--out", out]);
    expect(result.code).toBe(0);
    const body = JSON.parse(readFileSync(out, "utf8"));
    expect(body.slug).toBe("assets");
    expect(body.spec.title).toBe("Assets");
    expect(result.out).toContain(`omzero api POST /api/v1/platform/apis --data @${out}`);
    expect(run(["assets", "--kind", "config", "--out", out]).code).toBe(2);
  });

  test("usage mistakes exit with 2", () => {
    expect(run([]).code).toBe(2);
    expect(run(["--help"]).code).toBe(0);
    expect(run(["x1", "--kind", "go"]).err).toContain("--kind is one of server, plugin, config");
    expect(run(["a", "b", "--kind", "config"]).code).toBe(2);
  });
});
