import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { main } from "../src/cli.mjs";
import { fill, insertLine, isPluginId, nameProblem, nextBlock, parseArgs, rustEdits, titleOf } from "../src/scaffold.mjs";

const REPO = join(import.meta.dir, "..", "..", "..");
const SHARED = ["Cargo.toml", "AGENTS.md", "crates/omz-server/Cargo.toml", "crates/omz-server/src/modules.rs", "app/src/modules/registry.ts"];

const dirs = [];
function temp() {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "create-module-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A copy of the repository's shared files, enough for a Rust scaffold. */
function fakeRepo() {
  const dir = temp();
  for (const file of SHARED) {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    cpSync(join(REPO, file), join(dir, file));
  }
  return dir;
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

describe("arguments and names", () => {
  test("flags take values inline or next, switches take none", () => {
    expect(parseArgs(["widgets", "--kind", "rust", "--title=To do", "--no-edit"])).toEqual({
      words: ["widgets"],
      flags: { kind: "rust", title: "To do", "no-edit": true },
    });
    expect(() => parseArgs(["x", "--kind"])).toThrow("--kind needs a value");
  });

  test("names follow each kind's rule", () => {
    expect(nameProblem("rust", "widgets")).toBeNull();
    expect(nameProblem("rust", "t")).not.toBeNull();
    expect(nameProblem("rust", "my-widgets")).not.toBeNull();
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
    expect(fill("__BLOCK_____ID__.sql __BLOCK_END__", { ID: "widgets", BLOCK: "10000", BLOCK_END: "10999" })).toBe(
      "10000_widgets.sql 10999",
    );
  });
});

describe("migration blocks", () => {
  const table = "| Range | Owner |\n|---|---|\n| 9000 to 9999 | `omz-setup` |\n| 10000 to 19999 | Added modules |\n";

  test("the first free block of 1000 from 10000 on", () => {
    expect(nextBlock(table)).toBe(10000);
    expect(nextBlock(`${table}| 10000 to 10999 | \`omz-a\` |\n| 12000 to 12999 | \`omz-c\` |\n`)).toBe(11000);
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
});

describe("rust", () => {
  test("creates the crate and the page and registers both", () => {
    const repo = fakeRepo();
    const block = nextBlock(readFileSync(join(repo, "AGENTS.md"), "utf8"));
    const result = run(["widgets", "--kind", "rust", "--repo", repo]);
    expect(result.code).toBe(0);
    expect(result.out).not.toContain("Make these one-line edits yourself");
    expect(files(join(repo, "crates/omz-widgets")).sort()).toEqual([
      "Cargo.toml",
      "build.rs",
      `migrations/${block}_widgets.sql`,
      "src/api.rs",
      "src/lib.rs",
      "src/model.rs",
      "src/tests.rs",
    ]);
    const crate = (file) => readFileSync(join(repo, "crates/omz-widgets", file), "utf8");
    expect(crate("Cargo.toml")).toContain('name = "omz-widgets"');
    expect(crate("src/lib.rs")).toContain(`versions ${block} to ${block + 999}`);
    expect(crate("src/api.rs")).toContain('operation_id = "widgets.list"');
    expect(crate(`migrations/${block}_widgets.sql`)).toContain("CREATE TABLE omz.widgets_items");
    const page = readFileSync(join(repo, "app/src/modules/widgets/index.tsx"), "utf8");
    expect(page).toContain("export default function WidgetsPage()");
    for (const file of [...files(join(repo, "crates/omz-widgets")).map((f) => `crates/omz-widgets/${f}`), "app/src/modules/widgets/index.tsx"]) {
      expect(readFileSync(join(repo, file), "utf8")).not.toMatch(/__[A-Z_]+__/);
    }
    for (const edit of rustEdits("widgets", "Widgets", block)) {
      const lines = readFileSync(join(repo, edit.file), "utf8").split("\n");
      expect(lines.filter((l) => l === edit.line)).toHaveLength(1);
    }
    const modules = readFileSync(join(repo, "crates/omz-server/src/modules.rs"), "utf8");
    expect(modules).toMatch(/omz_widgets::spec\(\),\n\s*\]/);
    const agents = readFileSync(join(repo, "AGENTS.md"), "utf8");
    expect(agents).toContain(`| ${block} to ${block + 999} | \`omz-widgets\` |\n| 15000 to 19999 |`);
  });

  test("a second scaffold of the same id stops before writing", () => {
    const repo = fakeRepo();
    expect(run(["widgets", "--kind", "rust", "--repo", repo]).code).toBe(0);
    const again = run(["widgets", "--kind", "rust", "--repo", repo]);
    expect(again.code).toBe(2);
    expect(again.err).toContain("exists already");
  });

  test("--no-edit prints the registrations instead", () => {
    const repo = fakeRepo();
    const before = SHARED.map((file) => readFileSync(join(repo, file), "utf8"));
    const result = run(["notes", "--kind", "rust", "--repo", repo, "--no-edit", "--block", "15000"]);
    expect(result.code).toBe(0);
    expect(SHARED.map((file) => readFileSync(join(repo, file), "utf8"))).toEqual(before);
    expect(result.out).toContain('omz-notes = { path = "crates/omz-notes" }');
    expect(result.out).toContain("omz_notes::spec(),");
    expect(result.out).toContain("| 15000 to 15999 | `omz-notes` |");
  });

  test("outside a checkout it says so", () => {
    const result = run(["widgets", "--kind", "rust", "--repo", temp()]);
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
    expect(run(["x1", "--kind", "go"]).err).toContain("--kind is one of rust, plugin, config");
    expect(run(["a", "b", "--kind", "config"]).code).toBe(2);
  });
});
