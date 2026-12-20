import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("chat.css", import.meta.url), "utf8");

/** The declarations of the first top-level rule whose selector list is exactly `selector`. */
function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  if (!match?.[1]) throw new Error(`no rule for ${selector}`);
  return match[1];
}

describe("conversation header", () => {
  it("lets the title shrink so a long name never runs under the member count", () => {
    expect(rule(".chat-head-title")).toMatch(/flex: 1 1 auto;/);
    expect(rule(".chat-head-title")).toMatch(/min-width: 0;/);
    expect(rule(".chat-head-title h2")).toMatch(/min-width: 0;/);
    // The name wins over the description: it does not shrink, it is only capped at the title's width.
    expect(rule(".chat-head-title h2")).toMatch(/flex: 0 0 auto;/);
    expect(rule(".chat-head-title h2")).toMatch(/max-width: 100%;/);
    expect(rule(".chat-head-desc")).toMatch(/min-width: 0;/);
    expect(rule(".chat-head-title h2")).toMatch(/white-space: nowrap;/);
  });

  it("ends a long channel name in an ellipsis", () => {
    expect(rule(".chat-head-name,\n.chat-head-person")).toMatch(/overflow: hidden;/);
    expect(rule(".chat-head-name")).toMatch(/text-overflow: ellipsis;/);
  });

  it("keeps the actions with the member count at full width", () => {
    expect(rule(".chat-head-actions")).toMatch(/flex: none;/);
  });
});

/** The body of the top-level at-rule whose prelude is exactly `prelude`, nested rules included. */
function block(prelude: string): string {
  const start = css.indexOf(`\n${prelude} {`);
  if (start < 0) throw new Error(`no block for ${prelude}`);
  let depth = 0;
  for (let i = css.indexOf("{", start); i < css.length; i += 1) {
    if (css[i] === "{") depth += 1;
    if (css[i] === "}") depth -= 1;
    if (depth === 0) return css.slice(css.indexOf("{", start) + 1, i);
  }
  throw new Error(`unclosed block for ${prelude}`);
}

/** The declarations of `selector` inside `body`. */
function inner(body: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(body);
  if (!match?.[1]) throw new Error(`no rule for ${selector}`);
  return match[1];
}

// Measured at a 1014 px page: the chat is 764 px beside the app's sidebar,
// and three columns (252 + 400 for the topic) left the conversation 112 px.
// The layout switches on the chat's width, not the window's.
describe("chat columns", () => {
  it("makes the chat's box a size container named chat", () => {
    expect(rule(".content:has(> .chat)")).toMatch(/container: chat \/ inline-size;/);
  });

  it("lays the topic over the conversation when list, conversation and topic do not fit", () => {
    const narrow = block("@container chat (max-width: 1011px)");
    expect(inner(narrow, ".chat.with-thread")).toMatch(/grid-template-columns: 252px minmax\(0, 1fr\);/);
    const thread = inner(narrow, ".chat-thread");
    expect(thread).toMatch(/position: absolute;/);
    expect(thread).toMatch(/inset: 0 0 0 auto;/);
    expect(thread).toMatch(/width: min\(400px, 100%\);/);
    expect(thread).toMatch(/background: var\(--surface\);/);
  });

  it("keeps the three columns only while the conversation gets 360 px", () => {
    const at = Number(/@container chat \(max-width: (\d+)px\) \{\n {2}\.chat\.with-thread/.exec(css)?.[1]);
    expect(at + 1).toBe(252 + 360 + 400);
    expect(rule(".chat.with-thread")).toMatch(/grid-template-columns: 252px minmax\(0, 1fr\) minmax\(320px, 400px\);/);
  });

  it("uses the narrow-window layout by the chat's width, a 764 px chat included", () => {
    const narrow = block("@container chat (max-width: 900px)");
    expect(inner(narrow, ".chat,\n  .chat.with-thread")).toMatch(/grid-template-columns: 200px minmax\(0, 1fr\);/);
    expect(inner(narrow, ".chat-hint")).toMatch(/display: none;/);
  });

  it("keeps the window rule for phones as it was", () => {
    const phone = block("@media (max-width: 900px)");
    expect(inner(phone, ".chat-thread")).toMatch(/position: absolute;/);
    expect(inner(phone, ".chat,\n  .chat.with-thread")).toMatch(/grid-template-columns: 200px minmax\(0, 1fr\);/);
  });
});

describe("composer toolbar", () => {
  it("wraps its tools inside the conversation instead of painting them over the topic", () => {
    expect(rule(".chat-composer-bar")).toMatch(/flex-wrap: wrap;/);
    expect(rule(".chat-composer-tools")).toMatch(/flex-wrap: wrap;/);
    expect(rule(".chat-composer-tools")).toMatch(/min-width: 0;/);
  });
});

/** How many classes a selector names, a stand-in for its specificity here. */
const classes = (selector: string) => (selector.match(/\./g) ?? []).length;

describe("phones (640 px and narrower)", () => {
  const phone = block("@media (max-width: 640px)");
  const hide = ".chat-head-title .chat-head-desc,\n  .chat-head-label,\n  .chat-members,\n  .chat-thread-close";
  const show = ".chat-head-title.chat-head-title--sub .chat-head-desc";

  it("hides a channel's description but shows a search's query and result count under its title", () => {
    expect(inner(phone, hide)).toMatch(/display: none;/);
    expect(inner(phone, show)).toMatch(/display: block;/);
    // The showing rule must outweigh the hiding one, whatever their order.
    expect(classes(show)).toBeGreaterThan(classes(".chat-head-title .chat-head-desc"));
    expect(phone.indexOf(show)).toBeGreaterThan(phone.indexOf(hide));
  });

  it("puts the search result count in the header the phone rule shows", () => {
    const source = readFileSync(new URL("index.tsx", import.meta.url), "utf8");
    expect(source).toMatch(/<div className="chat-head-title chat-head-title--sub">\s*<h2>\s*<Icon name="search" \/> Search\s*<\/h2>\s*<span className="chat-head-desc[^"]*">[^\n]*resultCount\(/);
  });

  it("keeps a long composer placeholder on one line, ending in an ellipsis", () => {
    const placeholder = rule(".chat-composer-box textarea::placeholder");
    expect(placeholder).toMatch(/white-space: nowrap;/);
    expect(placeholder).toMatch(/overflow: hidden;/);
    expect(placeholder).toMatch(/text-overflow: ellipsis;/);
    // No narrower rule lets the placeholder wrap again.
    expect(css.match(/::placeholder\s*\{[^}]*white-space: (?!nowrap)/)).toBeNull();
  });
});
