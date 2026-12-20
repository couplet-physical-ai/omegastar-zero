import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import postcss from "postcss";
import { describe, expect, it } from "vitest";

// A danger button is red only on the button that confirms, inside the titled dialog that asks first.
// On a page, in a drawer or in a sheet it looks like any other button. Vitest runs in `app/`.
const cssFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return cssFiles(path);
    return name.endsWith(".css") ? [path] : [];
  });

describe("danger buttons", () => {
  it("take the error color only inside a confirming dialog", () => {
    const red: string[] = [];
    for (const file of cssFiles("src")) {
      postcss.parse(readFileSync(file, "utf8")).walkDecls((decl) => {
        const rule = decl.parent;
        if (rule?.type !== "rule" || !/var\(--error\)/.test(decl.value)) return;
        for (const selector of (rule as postcss.Rule).selectors) {
          if (/ui-btn--danger|people-deactivate/.test(selector)) red.push(selector);
        }
      });
    }
    expect(red.toSorted()).toEqual(['.ui-dialog .ui-btn--danger', '[role="alertdialog"] .ui-btn--danger'].toSorted());
  });
});
