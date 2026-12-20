// @vitest-environment jsdom
// Per remote keystroke on the ~600-block QA long page, p50/p95 over 60: CPU, renders, fibers reached, DOM churn.
// One test types a character into paragraph 10, the other adds a new paragraph after it.
// A keystroke must re-render a fixed handful of components and touch the DOM only where it changed.

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { DocStatic, type DocServices } from "../../editor/static";
import { LiveStatic } from "./LiveStatic";
import { releaseAllLiveDocs } from "../../data/liveDoc";

type Fiber = { tag: number; flags: number; child: Fiber | null; sibling: Fiber | null };

// React reads the DevTools hook when react-dom loads, so the stub goes in before any import runs.
const probe = vi.hoisted(() => {
  const COMPONENT_TAGS = new Set([0, 1, 11, 14, 15]);
  const p = { renders: 0, fibers: 0, hookCpu: 0, prev: new Set<Fiber>() };
  // A fiber object also in the previous commit was not reached this time: its PerformedWork flag is stale.
  const walk = (root: { current: Fiber }) => {
    const t0 = process.cpuUsage();
    const next = new Set<Fiber>();
    const stack: Fiber[] = [root.current];
    while (stack.length) {
      const f = stack.pop()!;
      next.add(f);
      const reached = !p.prev.has(f);
      p.fibers += Number(reached);
      if (reached && f.flags & 1 && COMPONENT_TAGS.has(f.tag)) p.renders++;
      if (f.sibling) stack.push(f.sibling);
      if (f.child) stack.push(f.child);
    }
    p.prev = next;
    const d = process.cpuUsage(t0);
    p.hookCpu += d.user + d.system;
  };
  // oxlint-disable-next-line eslint/no-underscore-dangle -- a library field with no public accessor
  (globalThis as Record<string, unknown>).__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    isDisabled: false,
    renderers: new Map(),
    inject: () => 1,
    onCommitFiberRoot: (_id: number, root: { current: Fiber }) => walk(root),
    onCommitFiberUnmount() {},
    onPostCommitFiberRoot() {},
    checkDCE() {},
  };
  return p;
});

type J = { type: string; attrs?: Record<string, unknown>; content?: J[]; text?: string };

let seq = 0;
const bid = () => (++seq).toString(36).padStart(10, "0");
const txt = (s: string): J => ({ type: "text", text: s });
const P = (s: string): J => ({ type: "paragraph", attrs: { blockId: bid(), indent: 0 }, content: [txt(s)] });
const H = (level: number, s: string): J => ({ type: "heading", attrs: { blockId: bid(), level, indent: 0 }, content: [txt(s)] });
const UL = (...xs: string[]): J => ({ type: "bulletList", attrs: { blockId: bid() }, content: xs.map((s) => ({ type: "listItem", attrs: { blockId: bid() }, content: [P(s)] })) });
const TOPICS = ["Leave", "Travel", "Equipment", "Security", "Benefits", "Safety"];

/** The QA seed's `longHandbook()`: 601 top-level blocks. */
const longHandbook = (): J[] => [
  P("Everything about working here, in one long page. Sections are numbered so readers can find their place."),
  ...Array.from({ length: 120 }, (_, i) => [
    H(2, `${i + 1}. ${TOPICS[i % 6]} policy, part ${Math.floor(i / 6) + 1}`),
    P(`Section ${i + 1} explains what applies, who approves it and where the forms live. It is reviewed every quarter by the People team.`),
    P("If anything here conflicts with your offer letter, the offer letter wins. Ask in #people for help with a specific case."),
    UL("Who it applies to", "How to request it", "Who approves it"),
    P(`Last reviewed in week ${(i % 52) + 1}.`),
  ]).flat(),
];

/** ProseMirror JSON as y-prosemirror stores it (null attrs are not stored). */
function toY(n: J): Y.XmlElement | Y.XmlText {
  if (n.type === "text") return new Y.XmlText(n.text);
  const el = new Y.XmlElement(n.type);
  for (const [k, v] of Object.entries(n.attrs ?? {})) if (v !== null) el.setAttribute(k, v as string);
  el.insert(0, (n.content ?? []).map(toY));
  return el;
}

/** The last text of the nth top-level paragraph, as the QA server's `/__qa/type` picks it. */
function paragraphText(d: Y.Doc, nth: number): Y.XmlText {
  const para = d.getXmlFragment("default").toArray().filter((n) => n instanceof Y.XmlElement && n.nodeName === "paragraph")[nth - 1] as Y.XmlElement;
  return para.toArray().filter((n) => n instanceof Y.XmlText).at(-1) as Y.XmlText;
}

const deep = (n: Node): number => {
  let c = 1;
  for (let k = n.firstChild; k; k = k.nextSibling) c += deep(k);
  return c;
};

function churn(records: MutationRecord[]) {
  const out = { added: 0, removed: 0, textEdits: 0 };
  for (const r of records) {
    if (r.type === "characterData") out.textEdits++;
    for (const n of r.addedNodes) out.added += deep(n);
    for (const n of r.removedNodes) out.removed += deep(n);
  }
  return out;
}

// oxlint-disable-next-line unicorn/no-array-sort -- sorts an array this code owns, as in the Folio source
const rank = (xs: number[], q: number) => [...xs].sort((a, b) => a - b)[Math.ceil(q * xs.length) - 1];
const frame = () => act(() => new Promise<void>((r) => requestAnimationFrame(() => r())));
const STABLE: Partial<DocServices> = {};
const TEXT = "Typing as a remote peer, one character at a time, into the tenth paragraph of the long page. ";
const KEYSTROKES = 60;

type Mode = "char" | "enter";
type Metric = "cpuUs" | "renders" | "fibers" | "added" | "removed" | "textEdits";

afterEach(() => {
  cleanup();
  // No release-grace timer of a page's live doc outlives the file (it would fire after the test DOM is gone).
  releaseAllLiveDocs();
});

/** Types `KEYSTROKES` remote keystrokes in `mode` and answers each metric per keystroke. */
async function measure(mode: Mode): Promise<{ m: Record<Metric, number[]>; container: HTMLElement }> {
  const d = new Y.Doc();
  d.getXmlFragment("default").insert(0, longHandbook().map(toY));
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(d));
  const last: { update: Uint8Array } = { update: new Uint8Array() };
  peer.on("update", (u: Uint8Array) => (last.update = u));
  const { container } = render(<LiveStatic Static={DocStatic} ydoc={d} synced visible initial={null} base={{ width: "narrow", services: STABLE }} />);
  const pending: MutationRecord[] = [];
  const mo = new MutationObserver((rs) => pending.push(...rs));
  mo.observe(container, { childList: true, subtree: true, characterData: true });
  const typed = paragraphText(peer, 10);
  const frag = peer.getXmlFragment("default");
  const at = frag.toArray().indexOf(typed.parent as Y.XmlElement) + 1;
  const m: Record<Metric, number[]> = { cpuUs: [], renders: [], fibers: [], added: [], removed: [], textEdits: [] };
  for (let i = 0; i < KEYSTROKES; i++) {
    if (mode === "enter") frag.insert(at, [toY({ type: "paragraph", attrs: { blockId: bid() } })]);
    else typed.insert(typed.length, TEXT[i % TEXT.length]!);
    Object.assign(probe, { renders: 0, fibers: 0, hookCpu: 0 });
    const c0 = process.cpuUsage();
    act(() => Y.applyUpdate(d, last.update, "peer"));
    await frame();
    const c = process.cpuUsage(c0);
    m.cpuUs.push(c.user + c.system - probe.hookCpu);
    m.renders.push(probe.renders);
    m.fibers.push(probe.fibers);
    const ch = churn(pending.splice(0).concat(mo.takeRecords()));
    m.added.push(ch.added);
    m.removed.push(ch.removed);
    m.textEdits.push(ch.textEdits);
  }
  mo.disconnect();
  const stats = Object.entries(m).map(([k, xs]) => `${k} p50=${rank(xs, 0.5)} p95=${rank(xs, 0.95)} max=${Math.max(...xs)}`);
  // Straight to stderr: Vitest hides console output of passing tests.
  process.stderr.write(`[keystroke-perf] mode=${mode} n=${KEYSTROKES} ${stats.join(" | ")}\n`);
  return { m, container };
}

describe("view-level reader: one remote keystroke on the long page", () => {
  it("a typed character re-renders two components and edits one text node", async () => {
    const { m, container } = await measure("char");
    expect(container.querySelectorAll(".os-doc-body > [data-block-id]").length).toBe(601);
    expect(container.textContent).toContain(`week 3.${TEXT.slice(0, 40)}`);
    expect(Math.max(...m.renders)).toBeLessThanOrEqual(2);
    expect(Math.max(...m.fibers)).toBeLessThanOrEqual(610);
    expect(Math.max(...m.added)).toBe(0);
    expect(Math.max(...m.removed)).toBe(0);
    expect(Math.max(...m.textEdits)).toBeLessThanOrEqual(1);
    // A loose ceiling: a keystroke that re-renders the page takes far longer.
    expect(rank(m.cpuUs, 0.5)).toBeLessThan(25_000);
  });

  it("a new paragraph re-renders two components and adds only its own nodes", async () => {
    const { m, container } = await measure("enter");
    expect(container.querySelectorAll(".os-doc-body > [data-block-id]").length).toBe(601 + KEYSTROKES);
    expect(container.textContent).toContain("week 3.");
    expect(Math.max(...m.renders)).toBeLessThanOrEqual(2);
    // The page grows by a block per keystroke: 601 blocks and 60 new ones keep the fibers reached under 700.
    expect(Math.max(...m.fibers)).toBeLessThanOrEqual(700);
    expect(Math.max(...m.added)).toBeLessThanOrEqual(2);
    expect(Math.max(...m.removed)).toBe(0);
    expect(Math.max(...m.textEdits)).toBe(0);
    expect(rank(m.cpuUs, 0.5)).toBeLessThan(25_000);
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
