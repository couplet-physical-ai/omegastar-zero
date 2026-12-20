// Hostile and huge markdown (review 1, findings 10 and 13): every case gives a document `validate` accepts,
// within a time and peak-memory bound. Each case runs in a child process, so its peak (`VmHWM`) is its own.
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import {
  type Doc,
  type Json,
  MAX_NODES,
  MarkdownOpts,
  type Node,
  fromMarkdown,
  fromMarkdownOnto,
  toMarkdownWith,
  validate,
} from "../index.ts";
import { Clock } from "./cpu_time/mod.ts";

const para = (i: number): Json => ({
  type: "paragraph",
  attrs: { blockId: `p${String(i).padStart(9, "0")}` },
  content: [
    { type: "text", text: `Paragraph ${i} with ` },
    { type: "text", text: "bold", marks: [{ type: "bold" }] },
    { type: "text", text: " text." },
  ],
});

function page(n: number): Doc {
  const content: Json[] = [];
  for (let i = 0; i < n; i++) content.push(para(i));
  return validate({ type: "doc", content });
}

const CASE_ENV = "DOCMODEL_BUDGET_CASE";
const TEST = "hostile_markdown_stays_within_time_and_memory";

/**
 * (name, seconds, MB of peak memory above the process at the start of the case). A result of `MAX_NODES` nodes
 * costs about 250 MB in a debug build; the 60k-block write-back is bounded by the whole process's peak.
 */
const CASES: [string, number, number][] = [
  ["ragged table 300", 5, 256],
  ["ragged table 1000", 5, 320],
  ["ragged table 2000", 5, 32],
  ["100k-column header", 5, 32],
  ["many padded tables", 5, 320],
  ["1 MB prose", 5, 32],
  ["1 MB short paragraphs", 10, 256],
  ["1 MB list items", 10, 256],
  ["1 MB hard breaks", 10, 192],
  ["1 MB raw html", 5, 128],
  ["1 MB carriers", 5, 96],
  ["1 MB unclosed fences", 5, 96],
  ["1 MB table rows", 10, 256],
  ["1 MB emphasis", 5, 96],
  ["1 MB brackets", 5, 96],
  ["1 MB colons", 5, 32],
  ["long link reference", 5, 64],
  ["60k-block write-back", 5, 1024],
];

/**
 * Documented differences in `docmodel.md`, "markdown_budget memory": cases where Bun's peak exceeds Rust's bound.
 * The test applies the ceiling shown above, about 1.25 times the highest of six measured runs.
 * Rust's peak measures allocator-held memory. Bun's includes conversion allocations and garbage not yet collected.
 * Conversions run on core's blocking pool (`runBlocking`) above 64 KiB, not on the event loop.
 * The time bounds above remain the same for every case.
 */
const TS_MB: Record<string, number> = {
  "1 MB short paragraphs": 400,
  "1 MB list items": 432,
  "1 MB hard breaks": 400,
  "1 MB raw html": 320,
  "1 MB carriers": 176,
  "1 MB unclosed fences": 152,
  "1 MB table rows": 384,
  "long link reference": 112,
  "1 MB colons": 42,
};

const ragged = (n: number): string => `${"|a".repeat(n)}\n${"|-".repeat(n)}\n${"|x\n".repeat(n)}`;

function input(name: string): string {
  switch (name) {
    case "ragged table 300":
      return ragged(300);
    case "ragged table 1000":
      return ragged(1000);
    case "ragged table 2000":
      return ragged(2000);
    case "100k-column header":
      return `${"|a".repeat(100_000)}\n${"|-".repeat(100_000)}\n`;
    case "many padded tables":
      return `${ragged(600)}\n\n`.repeat(100);
    case "1 MB prose":
      return "lorem ipsum dolor sit amet ".repeat(40_000);
    case "1 MB short paragraphs":
      return "a\n\n".repeat(350_000);
    case "1 MB list items":
      return "- a\n".repeat(260_000);
    default:
      return more(name);
  }
}

function more(name: string): string {
  switch (name) {
    case "1 MB hard breaks":
      return "a\\\n".repeat(350_000);
    case "1 MB raw html":
      return `<div>\n${"x\n".repeat(500_000)}`;
    case "1 MB carriers":
      return "<!-- b:aaaaaaaa -->\n".repeat(50_000);
    case "1 MB unclosed fences":
      return ":::panel\n".repeat(110_000);
    case "1 MB table rows":
      return `:::table\n${"::tr\n:::td\nx\n:::\n".repeat(55_000)}:::\n`;
    case "1 MB emphasis":
      return "*a **b ***c ".repeat(80_000);
    case "1 MB brackets":
      return "[".repeat(1_000_000);
    case "1 MB colons":
      return ":a".repeat(500_000);
    case "long link reference":
      return `[a]: https://x.io/${"a".repeat(100_000)}\n\n${"[x][a] ".repeat(100_000)}`;
    default:
      return "";
  }
}

function count(n: Node): number {
  let c = 1;
  for (const k of n.content) c += count(k);
  return c;
}

function procKb(key: string): number {
  let status = "";
  try {
    status = readFileSync("/proc/self/status", "utf8");
  } catch {
    status = "";
  }
  const line = status.split("\n").find((l) => l.startsWith(key)) ?? "";
  const v = line.split(/\s+/).filter((x) => x !== "")[1];
  return v !== undefined && /^[0-9]+$/.test(v) ? Number(v) : 0;
}

/**
 * Records the worker's idle RSS before conversion. The Bun runtime, loaded modules, and input form the baseline.
 * Start the peak at that RSS. Rust's bound counts conversion allocations without startup memory or input-building
 * garbage retained by a collector.
 * Collect first. Reset `VmHWM` to the current RSS with `/proc/self/clear_refs` value 5.
 * The later peak then measures the conversion itself.
 */
function idleBaseline(): number {
  Bun.gc(true);
  try {
    writeFileSync("/proc/self/clear_refs", "5");
  } catch {
    // Without it the peak may include start-up; the bound still holds or fails on the high side.
  }
  return procKb("VmRSS:");
}

/** Child side: runs one case and prints `ms peak_kb nodes valid`. */
function runCase(name: string): void {
  let work: () => Doc;
  let base: number;
  if (name === "60k-block write-back") {
    const d = page(60_000);
    const md = toMarkdownWith(d, { ...MarkdownOpts.default(), blockIds: true });
    const edited = md.replace("Paragraph 30000 ", "Paragraph thirty thousand ");
    work = () => fromMarkdownOnto(d, edited);
    base = procKb("VmRSS:");
  } else {
    const md = input(name);
    if (md === "") throw new Error(`unknown case ${name}`);
    work = () => fromMarkdown(md);
    base = idleBaseline();
  }
  const start = Clock.start();
  const d = work();
  const ms = Math.floor(start.elapsed());
  const whole = name === "60k-block write-back";
  const peak = Math.max(0, procKb("VmHWM:") - (whole ? 0 : base));
  let valid = true;
  try {
    validate(d.toJson());
  } catch {
    valid = false;
  }
  console.log(`BUDGET ${ms} ${peak} ${count(d.root())} ${valid}`);
}

/** Parent side: the child's report for `name`, killed past `limitMs`. */
async function child(name: string, limitMs: number): Promise<number[]> {
  const c = Bun.spawn([process.execPath, "test", import.meta.path, "-t", TEST, "--timeout", "3600000"], {
    env: { ...process.env, [CASE_ENV]: name },
    stdout: "pipe",
    stderr: "ignore",
    stdin: "ignore",
  });
  const textP = new Response(c.stdout).text();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = await Promise.race([
    c.exited.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), limitMs);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  if (timedOut) {
    c.kill(9);
    throw new Error(`${name}: still running after ${limitMs / 1000}s`);
  }
  const text = await textP;
  const line = text
    .split("\n")
    .map((l) => l.split("BUDGET ")[1])
    .find((l) => l !== undefined);
  if (line === undefined) throw new Error(`${name}: ${text}`);
  return line
    .split(/\s+/)
    .filter((v) => v !== "")
    .map((v) => (v === "true" ? 1 : /^[0-9]+$/.test(v) ? Number(v) : 0));
}

describe("tests", () => {
  test(
    TEST,
    async () => {
      const name = process.env[CASE_ENV];
      if (name !== undefined) {
        runCase(name);
        return;
      }
      for (const [caseName, secs, mb] of CASES) {
        const r = await child(caseName, (secs * 6 + 60) * 1000);
        if (r.length !== 4) throw new Error(`${caseName}: ${JSON.stringify(r)}`);
        const [ms, peakKb, nodes, valid] = r as [number, number, number, number];
        console.error(
          `${caseName.padEnd(24)} ${String(ms).padStart(6)} ms  peak +${String(Math.floor(peakKb / 1024)).padStart(5)} MB  ${String(nodes).padStart(7)} nodes`,
        );
        expect(valid, `${caseName}: validate refused the result`).toBe(1);
        expect(nodes <= MAX_NODES, `${caseName}: ${nodes} nodes`).toBe(true);
        expect(ms <= secs * 1000, `${caseName}: ${ms} ms (bound ${secs} s)`).toBe(true);
        const bound = TS_MB[caseName] ?? mb;
        const why = bound === mb ? "" : ` (Rust's bound ${mb} MB; documented difference)`;
        expect(peakKb <= bound * 1024, `${caseName}: peak +${Math.floor(peakKb / 1024)} MB (bound ${bound} MB${why})`).toBe(
          true,
        );
      }
    },
    7_200_000,
  );
});
