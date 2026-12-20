// Findings of every check, grouped for display, plus the text and JSON renderings.

import { styleText } from "node:util";

import { show } from "./json.ts";

export type Severity = "error" | "warning";

/**
 * BEHAVIOUR covers facts that programs, agents, and data depend on.
 * It includes exit codes, CLI stdout data, HTTP status and error codes, and the CLI help surface.
 * It also covers OpenAPI and MCP documents, including their prose, and migrations.
 * A BEHAVIOUR error fails the check.
 * WORDING covers CLI text for people, including error messages, hints, and help layout and phrasing.
 * WORDING appears in release notes and fails only with --strict-wording.
 * Findings without a class are BEHAVIOUR.
 */
export type FindingClass = "behaviour" | "wording";

export interface Finding {
  severity: Severity;
  /** BEHAVIOUR when absent. */
  class?: FindingClass;
  /** Display headings, outermost first: e.g. ["/api/v1/people", "GET people.list"]. */
  group: string[];
  /** What differs, short: e.g. "parameters › query limit › schema /type". */
  field: string;
  /** Set when golden/actual alone do not tell the story ("only in golden: a, b"). */
  message?: string;
  golden?: unknown;
  actual?: unknown;
  /** Which side lacks the value entirely. */
  absent?: "golden" | "actual";
  /** Logical JSON pointer into the golden document. */
  pointer?: string;
  /** Physical pointers where the compared nodes live (they differ from `pointer` behind a $ref). */
  goldenAt?: string;
  actualAt?: string;
  /** A unified diff for text mismatches. */
  diff?: string;
  /** Other places that reach the same finding (a shared component, for instance). */
  also?: string[];
}

export interface Skip {
  id: string;
  reason: string;
}

export interface Section {
  check: "openapi" | "mcp" | "cli" | "migrations" | "migrations-db" | "docs-bodies" | "http-edges";
  title: string;
  stats: Record<string, number | string>;
  findings: Finding[];
  skipped: Skip[];
  notes: string[];
  /** Set when the check could not run at all (unreachable server, unreadable file). */
  failure?: string;
}

export function newSection(check: Section["check"], title: string): Section {
  return { check, title, stats: {}, findings: [], skipped: [], notes: [] };
}

export function classOf(f: Finding): FindingClass {
  return f.class ?? "behaviour";
}

export interface ClassCounts {
  errors: number;
  warnings: number;
}

export interface Counts {
  /** By severity, both classes together. */
  errors: number;
  warnings: number;
  failures: number;
  skipped: number;
  behaviour: ClassCounts;
  wording: ClassCounts;
}

export function counts(sections: Section[]): Counts {
  const c: Counts = { errors: 0, warnings: 0, failures: 0, skipped: 0, behaviour: { errors: 0, warnings: 0 }, wording: { errors: 0, warnings: 0 } };
  for (const s of sections) {
    if (s.failure !== undefined) c.failures++;
    c.skipped += s.skipped.length;
    for (const f of s.findings) {
      const cls = c[classOf(f)];
      if (f.severity === "error") {
        c.errors++;
        cls.errors++;
      } else {
        c.warnings++;
        cls.warnings++;
      }
    }
  }
  return c;
}

export function passed(sections: Section[]): boolean {
  const c = counts(sections);
  return c.errors === 0 && c.failures === 0;
}

export interface RenderOptions {
  color: boolean;
  /** Show warnings (default true). */
  warnings: boolean;
  /** Show the physical pointers too. */
  verbose: boolean;
}

interface Node {
  label: string;
  children: Map<string, Node>;
  findings: Finding[];
}

function tree(findings: Finding[]): Node {
  const root: Node = { label: "", children: new Map(), findings: [] };
  for (const f of findings) {
    let node = root;
    for (const label of f.group) {
      let child = node.children.get(label);
      if (!child) {
        child = { label, children: new Map(), findings: [] };
        node.children.set(label, child);
      }
      node = child;
    }
    node.findings.push(f);
  }
  return root;
}

type Style = Parameters<typeof styleText>[0];

/** `text` in `style` when colour is on; the caller's on/off decision wins over the stream check. */
function paint(on: boolean, style: Style, text: string): string {
  return on ? styleText(style, text, { validateStream: false }) : text;
}

function describe(f: Finding): string {
  if (f.message !== undefined && f.golden === undefined && f.actual === undefined) return f.message;
  const parts: string[] = [];
  if (f.message !== undefined) parts.push(f.message);
  if (f.absent === "actual") parts.push(`golden ${show(f.golden)}, actual (absent)`);
  else if (f.absent === "golden") parts.push(`golden (absent), actual ${show(f.actual)}`);
  else if (f.golden !== undefined || f.actual !== undefined) parts.push(`golden ${show(f.golden)}, actual ${show(f.actual)}`);
  return parts.join("; ");
}

function indent(text: string, pad: string): string {
  return text
    .split("\n")
    .map((line) => (line === "" ? line : pad + line))
    .join("\n");
}

function renderFindings(findings: Finding[], options: RenderOptions, out: string[]): void {
  const c = options.color;
  const render = (node: Node, depth: number): void => {
    const pad = "  ".repeat(depth);
    for (const f of node.findings) {
      const mark = f.severity === "error" ? paint(c, "red", "✗") : paint(c, "yellow", "!");
      out.push(`${pad}${mark} ${f.field}: ${describe(f)}`);
      if (f.pointer !== undefined) out.push(paint(c, "dim", `${pad}    at ${f.pointer}`));
      if (options.verbose) {
        if (f.goldenAt !== undefined && f.goldenAt !== f.pointer) {
          out.push(paint(c, "dim", `${pad}    golden at ${f.goldenAt}`));
        }
        if (f.actualAt !== undefined && f.actualAt !== f.pointer) {
          out.push(paint(c, "dim", `${pad}    actual at ${f.actualAt}`));
        }
      }
      if (f.also !== undefined && f.also.length > 0) {
        const list = f.also.length > 8 ? [...f.also.slice(0, 8), `… ${f.also.length - 8} more`] : f.also;
        out.push(paint(c, "dim", `${pad}    reached from ${list.join(", ")}`));
      }
      if (f.diff !== undefined) out.push(indent(f.diff, `${pad}    `));
    }
    for (const child of node.children.values()) {
      out.push(`${pad}${paint(c, "bold", child.label)}`);
      render(child, depth + 1);
    }
  };
  render(tree(findings), 1);
}

function wordingSummary(w: ClassCounts): string {
  const n = w.errors + w.warnings;
  return `WORDING ${n} difference(s)${w.errors > 0 ? ` (${w.errors} failing: --strict-wording)` : ""}`;
}

export function renderText(sections: Section[], options: RenderOptions): string {
  const out: string[] = [];
  const c = options.color;
  const shownWording = (s: Section) => s.findings.filter((f) => classOf(f) === "wording" && (options.warnings || f.severity === "error"));
  for (const section of sections) {
    out.push(paint(c, "bold", `== ${section.check}: ${section.title}`));
    const stats = Object.entries(section.stats)
      .map(([k, v]) => `${k} ${v}`)
      .join(" · ");
    if (stats) out.push(`   ${stats}`);
    for (const note of section.notes) out.push(`   note: ${note}`);
    if (section.failure !== undefined) {
      out.push(paint(c, "red", `   ✗ could not run: ${section.failure}`));
    }
    const shown = section.findings.filter((f) => classOf(f) === "behaviour" && (options.warnings || f.severity === "error"));
    if (shown.length > 0) {
      out.push("");
      renderFindings(shown, options, out);
    }
    if (section.skipped.length > 0) {
      out.push("");
      out.push(`   skipped ${section.skipped.length}:`);
      for (const s of section.skipped.slice(0, 20)) out.push(`     - ${s.id}: ${s.reason}`);
      if (section.skipped.length > 20) out.push(`     … ${section.skipped.length - 20} more`);
    }
    const sc = counts([section]);
    const verdict =
      sc.failures > 0 ? paint(c, "red", "FAILED") : sc.errors > 0 ? paint(c, "red", "MISMATCH") : paint(c, "green", "MATCH");
    const listed = shownWording(section).length > 0 ? "listed under WORDING below" : "hidden with the warnings";
    const wording = sc.wording.errors + sc.wording.warnings > 0 ? ` · ${wordingSummary(sc.wording)} (${listed})` : "";
    out.push(
      `   ${verdict}: BEHAVIOUR ${sc.behaviour.errors} error(s), ${sc.behaviour.warnings} warning(s)${wording}${sc.skipped ? `, ${sc.skipped} skipped` : ""}`,
    );
    out.push("");
  }
  const withWording = sections.filter((s) => shownWording(s).length > 0);
  if (withWording.length > 0) {
    out.push(paint(c, "bold", "== WORDING (release notes)"));
    out.push("   CLI messages, hints and help text that differ from the golden; they fail only with --strict-wording.");
    for (const section of withWording) {
      out.push("");
      out.push(paint(c, "bold", `   ${section.check}: ${section.title}`));
      renderFindings(shownWording(section), options, out);
    }
    out.push("");
  }
  const total = counts(sections);
  const ok = passed(sections);
  out.push(
    `${ok ? paint(c, "green", "parity: MATCH") : total.errors === 0 ? paint(c, "red", "parity: FAILED") : paint(c, "red", "parity: MISMATCH")} — BEHAVIOUR ${total.behaviour.errors} error(s), ${total.behaviour.warnings} warning(s) · ${wordingSummary(total.wording)} · ${total.failures} check(s) failed to run, ${total.skipped} skipped`,
  );
  return out.join("\n");
}

export function renderJson(sections: Section[]): string {
  const total = counts(sections);
  return JSON.stringify(
    {
      ok: passed(sections),
      errors: total.errors,
      warnings: total.warnings,
      failures: total.failures,
      skipped: total.skipped,
      behaviour: total.behaviour,
      wording: total.wording,
      sections: sections.map((s) => ({ ...s, findings: s.findings.map((f) => ({ ...f, class: classOf(f) })) })),
    },
    null,
    2,
  );
}
