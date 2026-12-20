import { readFileSync } from "node:fs";

import postcss from "postcss";
import { describe, expect, it } from "vitest";

// On a page a danger button looks like any other button; only the confirming button in its dialog is red.
// People's own buttons ("Deactivate person", "Delete team", "Delete person…") must not paint themselves red.
// Vitest runs in `app/`.
const PEOPLE = postcss.parse(readFileSync("src/modules/people/people.css", "utf8"));
const UI = postcss.parse(readFileSync("src/ui/ui.css", "utf8"));

const BUTTON_CLASSES = /\.(people-deactivate|people-text-button|ui-btn--danger)\b/;

/** `selector { property: value }` for each declaration whose value names the error color. */
function red(sheet: postcss.Root, match: RegExp): string[] {
  const found: string[] = [];
  sheet.walkDecls((decl) => {
    const rule = decl.parent;
    if (rule?.type !== "rule" || !decl.value.includes("--error")) return;
    for (const selector of (rule as postcss.Rule).selectors) {
      if (match.test(selector)) found.push(`${selector} { ${decl.prop}: ${decl.value} }`);
    }
  });
  return found;
}

describe("People's danger buttons", () => {
  it("take no error color from People's stylesheet", () => {
    expect(red(PEOPLE, BUTTON_CLASSES)).toEqual([]);
  });

  it("are red only as the confirming button inside a dialog", () => {
    expect(red(UI, /\.ui-btn--danger\b/)).toEqual([
      ".ui-dialog .ui-btn--danger { --btn-fg: var(--error) }",
      '[role="alertdialog"] .ui-btn--danger { --btn-fg: var(--error) }',
    ]);
  });
});
