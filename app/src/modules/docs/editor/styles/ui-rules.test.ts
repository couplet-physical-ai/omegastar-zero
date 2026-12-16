// @vitest-environment jsdom
// UI hard rule as a test: no coloured borders, outlines or rings anywhere in the editor's CSS (state is a glyph and
// a text colour; selection is a neutral hairline). Keyboard focus rings on controls are the one exception.
import "../testing/setup";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import postcss from "postcss";

const ROOT = resolve(process.cwd(), "src/modules/docs/editor");
const EDGE = /^(outline|border|box-shadow)/;
const COLOUR = /--(focus-ring|focus-color|accent[\w-]*|info|warn|bad|ok)\b|#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/i;
const TINT = /--(accent[\w-]*|focus-ring|focus-color)\b/;
/** Keyboard focus on controls, and the collaborator caret (its colour is who it is). */
const EXEMPT_SELECTOR = /:focus-visible|:focus\b|\.os-caret/;

function cssFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return f === "dev" || f === "node_modules" ? [] : cssFiles(p);
    return p.endsWith(".css") ? [p] : [];
  });
}

describe("editor CSS follows the no-coloured-border rule", () => {
  it("has no coloured outline, border or ring, and no accent tint", () => {
    const bad: string[] = [];
    for (const file of cssFiles(ROOT)) {
      postcss.parse(readFileSync(file, "utf8")).walkDecls((d) => {
        const rule = d.parent as postcss.Rule;
        const sel = rule.selector ?? "";
        if (EXEMPT_SELECTOR.test(sel)) return;
        const edge = EDGE.test(d.prop) && COLOUR.test(d.value);
        const tint = d.prop.startsWith('background') && TINT.test(d.value);
        if (edge || tint) bad.push(`${relative(ROOT, file)}: ${sel} { ${d.prop}: ${d.value} }`);
      });
    }
    expect(bad).toEqual([]);
  });

});

/** What each `all: unset` rule styles. Unset also drops what WebKit's UA sheet gives an element, so each kind
 * restates what it needs; a new unset rule must be added here (and classified) before it passes. */
type Kind = "button" | "draggable" | "grip" | "option";
const UNSET: Record<string, Kind> = {
  ".os-ib": "button",
  ".os-swatch": "button",
  ".os-diff .os-diff-gap": "button",
  ".os-expand-toggle": "button",
  ".os-code-actions button": "button",
  ".os-include-link": "button",
  ".os-embed-play": "button",
  ".os-in-textbtn": "button",
  ".os-in-day": "button",
  ".os-in-tone": "button",
  ".os-rich-action": "button",
  ".os-upload-btn": "button",
  ".os-fmt-card-link": "button",
  ".os-fmt-textbtn": "button",
  ".os-blk-hbtn": "draggable",
  ".os-tbl-grip": "grip",
  ".os-in-emoji-cell": "option",
};
/** Elements with the HTML draggable attribute, by class: each needs -webkit-user-drag: element in WebKit. */
const DRAGGABLE = [".os-blk-grip"];

type Decl = { sel: string; prop: string; value: string };
function allDecls(): Decl[] {
  const out: Decl[] = [];
  for (const file of cssFiles(ROOT)) {
    postcss.parse(readFileSync(file, "utf8")).walkDecls((d) => {
      for (const sel of ((d.parent as postcss.Rule).selector ?? "").split(",")) out.push({ sel: sel.trim(), prop: d.prop, value: d.value.trim() });
    });
  }
  return out;
}

const has = (ds: Decl[], sel: string, prop: string, value?: RegExp) => ds.some((d) => d.sel === sel && d.prop === prop && (!value || value.test(d.value)));
const focusRule = (ds: Decl[], sel: string) => ds.some((d) => d.sel === `${sel}:focus-visible`);
const NEEDS: Record<Kind, (ds: Decl[], sel: string) => string | null> = {
  button: (ds, sel) => (focusRule(ds, sel) ? null : "no :focus-visible rule (unset drops the UA focus outline)"),
  draggable: (ds, sel) => (focusRule(ds, sel) ? null : "no :focus-visible rule"),
  grip: (ds, sel) => (has(ds, sel, "touch-action", /^none$/) ? null : "pointer-dragged: needs touch-action: none"),
  option: () => null,
};

describe("`all: unset` never drops a behaviour the element needs (WebKit)", () => {
  it("every unset rule is classified and restates what its kind needs", () => {
    const ds = allDecls();
    const unset = [...new Set(ds.filter((d) => d.prop === "all" && d.value === "unset").map((d) => d.sel))];
    const bad = unset.flatMap((sel) => {
      const kind = UNSET[sel];
      if (!kind) return [`${sel}: unclassified \`all: unset\` rule (add it to UNSET with what it styles)`];
      const why = NEEDS[kind](ds, sel);
      return why ? [`${sel}: ${why}`] : [];
    });
    expect(bad).toEqual([]);
    expect(Object.keys(UNSET).toSorted()).toEqual([...unset].toSorted());
  });

  it("every draggable element keeps -webkit-user-drag: element, and the list matches the source", () => {
    const ds = allDecls();
    for (const sel of DRAGGABLE) expect(has(ds, sel, "-webkit-user-drag", /^element$/), sel).toBe(true);
    const tsx = (dir: string): string[] =>
      readdirSync(dir).flatMap((f) => {
        const p = join(dir, f);
        if (statSync(p).isDirectory()) return f === "dev" ? [] : tsx(p);
        return /\.tsx?$/.test(f) && !/\.test\./.test(f) ? [readFileSync(p, "utf8")] : [];
      });
    const attrs = tsx(ROOT).flatMap((src) => src.match(/\sdraggable(?:=\{true\})?(?=[\s>/])/g) ?? []);
    expect(attrs.length).toBe(DRAGGABLE.length);
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
