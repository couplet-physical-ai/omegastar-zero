import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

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
  serviceText,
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
  const table = "| Range | Owner |\n|---|---|\n| 19000 to 19999 | `expenses` |\n| 20000 to 29999 | Added modules |\n";

  test("the first free block of 1000 from 20000 on", () => {
    expect(nextBlock(table)).toBe(20000);
    expect(nextBlock(`${table}| 20000 to 20999 | \`omz-a\` |\n| 22000 to 22999 | \`omz-c\` |\n`)).toBe(21000);
  });

  test("blocks with migrations count as taken, even without a row in the table", () => {
    expect(nextBlock(table, [20000, 21000])).toBe(22000);
    const repo = temp();
    expect(migrationBlocks(repo)).toEqual([]);
    migration(repo, "alpha", "20000_alpha.sql");
    migration(repo, "alpha", "20001_more.sql");
    migration(repo, "beta", "21500_beta.sql");
    migration(repo, "beta", "index.ts");
    mkdirSync(join(repo, "server/src/modules/gamma"), { recursive: true });
    expect(migrationBlocks(repo)).toEqual([20000, 21000]);
  });

  test("the real AGENTS.md table gives an added module 20000 or later", () => {
    expect(nextBlock(readFileSync(join(REPO, "AGENTS.md"), "utf8"), migrationBlocks(REPO))).toBeGreaterThanOrEqual(20000);
  });

  test("no block left is an error", () => {
    const full = Array.from({ length: 10 }, (_, i) => `| ${20000 + i * 1000} to ${20999 + i * 1000} | x |`).join("\n");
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
    const [imports, entry] = serverEdits("widgets", "Widgets", 20000);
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
    expect(result.out).toContain("bun run test widgets");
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

    // The page goes with the work modules, above the marker, so Builder stays last in the nav.
    const registry = read(repo, "app/src/modules/registry.ts").split("\n");
    const at = registry.findIndex((line) => line.includes('id: "widgets"'));
    expect(registry[at + 1]).toMatch(/^\s*\/\/ Added modules go above this line/);
    expect(registry.findIndex((line) => line.includes('id: "builder"'))).toBeGreaterThan(at);

    // Schema names are global in the merged document, so each carries the module's name.
    const openapi = read(repo, "server/src/modules/widgets/openapi.ts");
    for (const name of ["WidgetsItem", "WidgetsItemPage", "NewWidgetsItem", "WidgetsItemPatch"]) expect(openapi).toContain(`"${name}"`);
    expect(openapi).not.toMatch(/register\(\s*"(Item|ItemPage|NewItem|ItemPatch)"/);

    const page = read(repo, "app/src/modules/widgets/index.tsx");
    expect(page).toContain("export default function WidgetsPage()");
    for (const file of [...files(join(repo, MODULE)).map((f) => `${MODULE}/${f}`), "app/src/modules/widgets/index.tsx", "app/src/modules/widgets/index.test.tsx", "app/src/modules/widgets/rules.ts"]) {
      expect(read(repo, file)).not.toMatch(/__[A-Z_]+__/);
    }
    for (const edit of serverEdits("widgets", "Widgets", block)) {
      expect(read(repo, edit.file).split("\n").filter((l) => l === edit.line)).toHaveLength(1);
    }
    const modules = read(repo, "server/src/server/modules.ts");
    expect(modules).toMatch(/^import \{ spec as widgetsSpec \} from "\.\.\/modules\/widgets\/index\.ts";$/m);
    expect(modules).toMatch(/widgetsSpec\(\),\n(\s*\/\/.*\n)*\s*\];/);
    const marker = agentsBefore.split("\n").find((l) => /^\|\s*\d+ to \d+\s*\|\s*Added modules/.test(l));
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
    const result = run(["notes", "--kind", "server", "--repo", repo, "--no-edit", "--block", "20000"]);
    expect(result.code).toBe(0);
    expect(SHARED.map((file) => read(repo, file))).toEqual(before);
    expect(result.out).toContain("Make these one-line edits yourself");
    expect(result.out).toContain('import { spec as notesSpec } from "../modules/notes/index.ts";');
    expect(result.out).toContain("notesSpec(),");
    expect(result.out).toContain('{ id: "notes", name: "Notes", path: "/notes", page: lazy(() => import("./notes")) },');
    expect(result.out).toContain("| 20000 to 20999 | `notes` |");
    expect(existsSync(join(repo, "server/src/modules/notes/migrations/20000_notes.sql"))).toBe(true);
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
    migration(repo, "alpha", "21000_alpha.sql");
    expect(run(["notes", "--kind", "server", "--repo", repo, "--block", "21000"]).err).toContain("21000 is taken already");
    expect(run(["notes", "--kind", "server", "--repo", repo, "--block", "19000"]).err).toContain("--block is a multiple of 1000 from 20000");
    expect(run(["notes", "--kind", "server", "--repo", repo, "--block", "20500"]).err).toContain("--block is a multiple of 1000");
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
    expect(result.err).toContain("--kind is one of server, plugin, service, config");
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
      "src/notes.ts",
      "test/notes.test.ts",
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
    expect(run(["x1", "--kind", "go"]).err).toContain("--kind is one of server, plugin, service, config");
    expect(run(["a", "b", "--kind", "config"]).code).toBe(2);
  });
});

describe("service", () => {
  /** A fake checkout with the real hello-service example in it. */
  function serviceRepo() {
    const repo = fakeRepo();
    cpSync(join(REPO, "examples/hello-service"), join(repo, "examples/hello-service"), {
      recursive: true,
      filter: (path) => !/\/(node_modules|dist)(\/|$)/.test(path),
    });
    return repo;
  }

  test("a service module copied from hello-service under the new id, next to the checkout's packages", () => {
    const repo = serviceRepo();
    const dir = join(temp(), "notes");
    const result = run(["notes", "--kind", "service", "--repo", repo, "--dir", dir]);
    expect(result.code).toBe(0);
    const made = files(dir).sort();
    expect(made).toContain("omz-module.json");
    expect(made).toContain("ui/package.json");
    expect(made).not.toContain("bun.lock");
    expect(made).not.toContain("ui/bun.lock");
    const manifest = JSON.parse(readFileSync(join(dir, "omz-module.json"), "utf8"));
    expect(manifest.id).toBe("notes");
    expect(manifest.name).toBe("Notes");
    expect(manifest.runtime.image).toBe("localhost/omz-notes-service:0.1.0");
    expect(manifest.api.prefix).toBe("/api/v1/notes");
    expect(Object.keys(manifest.permissions)).toEqual(["notes:greet"]);
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    expect(pkg.dependencies["@omegastar-zero/service-sdk"]).toBe(`file:${relative(dir, join(repo, "packages"))}/service-sdk`);
    const ui = JSON.parse(readFileSync(join(dir, "ui/package.json"), "utf8"));
    expect(ui.devDependencies["@omegastar-zero/sdk"]).toBe(`file:${relative(join(dir, "ui"), join(repo, "packages"))}/sdk`);
    expect(ui.scripts.build).toContain("bun --bun vite build");
    expect(pkg.scripts["set-version"]).toBe("bun scripts/set-version.ts");
    expect(made).toContain("scripts/set-version.ts");
    for (const file of made) {
      const text = readFileSync(join(dir, file), "utf8").replace("from examples/hello-service.", "");
      expect(text).not.toMatch(/hello/i);
      expect(text).not.toContain("--frozen-lockfile");
    }
    expect(readFileSync(join(dir, "README.md"), "utf8")).toContain(`](${relative(dir, repo)}/docs/build/service.md)`);
    expect(result.out).toContain("omzero modules install omz-module.json");
  });

  test("a built-in module's id, a bad id and an existing directory are refused", () => {
    const repo = serviceRepo();
    mkdirSync(join(repo, "server/src/modules/people"), { recursive: true });
    expect(run(["people", "--kind", "service", "--repo", repo, "--dir", join(temp(), "x")]).err).toContain("built-in module");
    expect(run(["Notes", "--kind", "service", "--repo", repo]).code).toBe(2);
    const dir = temp();
    expect(run(["notes", "--kind", "service", "--repo", repo, "--dir", dir]).err).toContain("exists already");
  });

  test("set-version writes the new version in every place, and the image tag", () => {
    const repo = serviceRepo();
    const dir = join(temp(), "notes");
    expect(run(["notes", "--kind", "service", "--repo", repo, "--dir", dir]).code).toBe(0);
    const bump = spawnSync("bun", ["scripts/set-version.ts", "0.2.0"], { cwd: dir, encoding: "utf8" });
    expect(bump.status).toBe(0);
    const manifest = JSON.parse(readFileSync(join(dir, "omz-module.json"), "utf8"));
    expect([manifest.version, manifest.runtime.image]).toEqual(["0.2.0", "localhost/omz-notes-service:0.2.0"]);
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    expect([pkg.version, pkg.scripts.image.includes(":0.2.0 ")]).toEqual(["0.2.0", true]);
    expect(JSON.parse(readFileSync(join(dir, "ui/package.json"), "utf8")).version).toBe("0.2.0");
    expect(JSON.parse(readFileSync(join(dir, "ui/omegastar-plugin.json"), "utf8")).version).toBe("0.2.0");
    expect(readFileSync(join(dir, "src/openapi.ts"), "utf8")).toContain('version: "0.2.0"');
    const left = files(dir).filter((file) => readFileSync(join(dir, file), "utf8").includes("0.1.0"));
    expect(left).toEqual([]);
    expect(spawnSync("bun", ["scripts/set-version.ts", "two"], { cwd: dir, encoding: "utf8" }).status).toBe(2);
  });

  test("the text of a file becomes the new module's", () => {
    expect(serviceText("hello hello:greet HELLO_KEY Hello", "notes", "Notes", "../x")).toBe("notes notes:greet NOTES_KEY Notes");
    expect(serviceText('"file:../../../packages/sdk"', "notes", "Notes", "../../x")).toBe('"file:../../x/packages/sdk"');
    expect(serviceText("[Service module](../../docs/build/service.md)", "n", "N", "../x")).toBe("[Service module](../x/docs/build/service.md)");
    expect(serviceText("cd ui && bun install --frozen-lockfile && vite build", "n", "N", "p")).toBe("cd ui && bun install && bun --bun vite build");
    expect(serviceText("`${actor.name} says hello` placeholder=\"Say hello\"", "notes", "Notes", "p")).toBe("`${actor.name} sends a greeting` placeholder=\"Write a greeting\"");
    expect(serviceText("sudo k3s ctr images import hello.tar", "notes", "Notes", "p")).toBe("sudo k3s ctr --namespace k8s.io images import notes.tar");
    expect(serviceText('"description": "Send a greeting to a colleague; they get a notification. A service module example."', "notes", "Notes", "p")).toBe(
      '"description": "TODO: say what Notes does. It starts as a copy of the greetings example."',
    );
    expect(serviceText("bun --bun vite build", "n", "N", "p")).toBe("bun --bun vite build");
  });
});
