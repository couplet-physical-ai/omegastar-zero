//! `bun run test` starts one `bun test` process per module path. Several processes can run at once.
//!
//! Rust gave every crate its own test binary. Per-module processes isolate statics ported from `OnceLock` and `Lazy`.
//! Test groups include `src/core`, `src/server`, `src/cli`, `build`, each `src/lib/*`, and each `src/modules/*`.
//! MCP tests run within each module group. `src/main.test.ts` runs as its own group.
//! The repository's `tests/parity` suite runs from the repository root with `bun test tests/parity`.
//! Branches without `tests/parity` omit that group.
//!
//! Usage: `bun run test [group…] [-- bun-test-args…]`.
//! A group can be a name such as `core`, `docs`, or `lib/update`, or a path such as `src/modules/docs`.
//! Pass no group to run all tests.
//! `--max-concurrency N` defaults to the CPU count.
//! `--group-timeout SECONDS` defaults to 1800. A group still running then is killed and fails.
//! The exit status is non-zero when any group fails.

import { availableParallelism } from "node:os";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SRC = join(ROOT, "src");
/// The repository root, where the parity suite runs.
const REPO = join(ROOT, "..");

/// A set of test files run by one `bun test` process.
interface Group {
  name: string;
  /// The path given to `bun test`, relative to `cwd` (`./src/core`).
  path: string;
  /// Where `bun test` runs: the server package, or the repository root for the parity suite.
  cwd?: string;
}

interface Outcome {
  group: Group;
  code: number;
  pass: number;
  fail: number;
  seconds: number;
  output: string;
  timedOut: boolean;
}

function hasTests(dir: string): boolean {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory() ? hasTests(path) : entry.name.endsWith(".test.ts")) return true;
  }
  return false;
}

function subdirs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => statSync(join(dir, name)).isDirectory())
    .toSorted();
}

/// Every group that has test files, in a stable order.
export function discoverGroups(src = SRC, repo = REPO, build = join(ROOT, "build")): Group[] {
  const groups: Group[] = [];
  const add = (name: string, dir: string): void => {
    if (existsSync(dir) && hasTests(dir)) groups.push({ name, path: `./${relative(ROOT, dir)}` });
  };
  add("core", join(src, "core"));
  add("server", join(src, "server"));
  add("cli", join(src, "cli"));
  add("build", build);
  for (const lib of subdirs(join(src, "lib"))) add(`lib/${lib}`, join(src, "lib", lib));
  for (const module of subdirs(join(src, "modules"))) add(module, join(src, "modules", module));
  if (existsSync(join(src, "main.test.ts"))) groups.push({ name: "main", path: "./src/main.test.ts" });
  const parity = join(repo, "tests", "parity");
  if (existsSync(parity) && hasTests(parity)) groups.push({ name: "parity", path: "tests/parity", cwd: repo });
  return groups;
}

interface Args {
  selected: string[];
  forwarded: string[];
  concurrency: number;
  groupTimeoutMs: number;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { selected: [], forwarded: [], concurrency: availableParallelism(), groupTimeoutMs: 1_800_000 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--") {
      args.forwarded.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "--max-concurrency" || arg === "--group-timeout") {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value < 1) throw new Error(`${arg} needs a positive whole number`);
      if (arg === "--max-concurrency") args.concurrency = value;
      else args.groupTimeoutMs = value * 1000;
    } else if (arg.startsWith("-")) {
      args.forwarded.push(arg);
    } else {
      args.selected.push(arg);
    }
  }
  return args;
}

function select(groups: Group[], wanted: string[]): Group[] {
  if (wanted.length === 0) return groups;
  return wanted.map((want) => {
    const path = want.startsWith("./") ? want : `./${want}`;
    const found = groups.find((group) => group.name === want || group.path === path || group.path === path.replace(/\/$/, ""));
    if (found === undefined) throw new Error(`no test group ${want} (groups: ${groups.map((g) => g.name).join(", ")})`);
    return found;
  });
}

/// The last `N pass` / `N fail` counts in a `bun test` summary.
function count(output: string, word: "pass" | "fail"): number {
  const matches = [...output.matchAll(new RegExp(`^\\s*(\\d+) ${word}$`, "gm"))];
  return Number(matches.at(-1)?.[1] ?? 0);
}

async function run(group: Group, forwarded: string[], timeoutMs: number): Promise<Outcome> {
  const started = performance.now();
  const child = Bun.spawn(["bun", "test", group.path, ...forwarded], {
    cwd: group.cwd ?? ROOT,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, FORCE_COLOR: "0" },
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, timeoutMs);
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const code = await child.exited;
  clearTimeout(timer);
  const output = `${stdout}${stderr}`;
  return {
    group,
    code: timedOut ? 124 : code,
    pass: count(output, "pass"),
    fail: count(output, "fail"),
    seconds: (performance.now() - started) / 1000,
    output,
    timedOut,
  };
}

/// Runs `groups` at most `concurrency` at a time, reporting each as it ends.
export async function runAll(
  groups: Group[],
  forwarded: string[],
  concurrency: number,
  timeoutMs: number,
  report: (outcome: Outcome) => void,
): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < groups.length) {
      const group = groups[next++];
      if (group === undefined) break;
      const outcome = await run(group, forwarded, timeoutMs);
      outcomes.push(outcome);
      report(outcome);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, groups.length)) }, () => worker()));
  return outcomes;
}

function failed(outcome: Outcome): boolean {
  return outcome.code !== 0 || outcome.fail > 0;
}

async function main(): Promise<number> {
  const args = parseArgs(Bun.argv.slice(2));
  // Every database the run's tests make carries this tag.
  // Tests end their databases' sessions and leave the DROP, which waits for a whole-cluster checkpoint, to this
  // runner: one batch after the last group.
  const { dropDeadRuns, dropRun, holdRun, newRunTag, requestedCheckpoints, syncsToDisk } = await import("../src/core/testing.ts");
  if ((await syncsToDisk()) === true) {
    process.stdout.write(
      "note: the test database server has fsync on, so a checkpoint can take a minute and tests that drop a database\n" +
        "may time out. On a server that holds only test data: ALTER SYSTEM SET fsync = off; SELECT pg_reload_conf();\n",
    );
  }
  const tag = newRunTag();
  process.env["OMZ_TEST_RUN"] = tag;
  const held = await holdRun(tag);
  const stale = await dropDeadRuns();
  if (stale.length > 0) process.stdout.write(`dropped ${stale.length} test databases of earlier runs that died\n`);
  const before = await requestedCheckpoints();
  try {
    return await runGroups(args);
  } finally {
    const during = await requestedCheckpoints();
    const left = await dropRun(tag);
    if (before !== null && during !== null) {
      process.stdout.write(`requested checkpoints during the tests: ${during - before}\n`);
    }
    // A test that drops its database leaves it as `omz_t_<run>__<id>`; any other name was never dropped.
    const leaked = left.filter((name) => !name.startsWith(`omz_t_${tag}__`));
    process.stdout.write(`dropped the run's ${left.length} test databases after the tests\n`);
    if (leaked.length > 0) process.stdout.write(`test databases no test dropped: ${leaked.join(", ")}\n`);
    await held?.end({ timeout: 5 });
  }
}

async function runGroups(args: ReturnType<typeof parseArgs>): Promise<number> {
  const groups = select(discoverGroups(), args.selected);
  process.stdout.write(`running ${groups.length} test groups, ${args.concurrency} at a time\n`);
  const outcomes = await runAll(groups, args.forwarded, args.concurrency, args.groupTimeoutMs, (outcome) => {
    const status = failed(outcome) ? (outcome.timedOut ? "TIMEOUT" : "FAIL") : "ok";
    process.stdout.write(
      `${status.padEnd(7)} ${outcome.group.name.padEnd(14)} ${String(outcome.pass).padStart(5)} pass ` +
        `${String(outcome.fail).padStart(4)} fail  ${outcome.seconds.toFixed(1)}s\n`,
    );
  });
  const bad = outcomes.filter(failed);
  for (const outcome of bad) {
    process.stdout.write(`\n===== ${outcome.group.name} (${outcome.group.path}) exit ${outcome.code} =====\n`);
    process.stdout.write(outcome.output);
  }
  const pass = outcomes.reduce((sum, o) => sum + o.pass, 0);
  const fail = outcomes.reduce((sum, o) => sum + o.fail, 0);
  process.stdout.write(
    `\n${outcomes.length} groups: ${pass} pass, ${fail} fail` +
      (bad.length === 0 ? "\n" : `; failed groups: ${bad.map((o) => o.group.name).join(", ")}\n`),
  );
  return bad.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exit(await main());
