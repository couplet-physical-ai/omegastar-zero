import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Field, Input, Switch } from "./controls";
import { StatusDot, initials } from "./feedback";
import { Table } from "./layout";

describe("initials", () => {
  it.each([
    ["Ada Lovelace", "AL"],
    ["ada", "A"],
    ["grace brewster hopper", "GB"],
    ["ada.lovelace@example.com", "A"],
    ["  ", "?"],
  ])("%s → %s", (name, expected) => {
    expect(initials(name)).toBe(expected);
  });

  it("matches the server's initials photo everywhere in the app", async () => {
    const people = await import("../modules/people/types");
    const docs = await import("../modules/docs/host/human");
    const cases: [string, string][] = [
      ["Ada Example", "AE"],
      ["victor.bastos", "V"],
      ["Ada B Example", "AB"],
      ["", "?"],
    ];
    for (const [name, expected] of cases) {
      expect(initials(name)).toBe(expected);
      expect(people.initials(name)).toBe(expected);
      expect(docs.initialsOf(name)).toBe(expected);
    }
    expect(docs.initialsOf("Ada (agent)")).toBe("A");
  });
});

/** A plain Field labelled Amount, with its control wrapped by the label or pointed at by id. */
const amountField = (required: boolean | undefined, wrapped: boolean) =>
  renderToStaticMarkup(
    <Field label="Amount" required={required}>
      {wrapped ? <Input /> : (id) => <Input id={id} />}
    </Field>,
  );
const markedAmount = (word: string) => `>Amount<span class="ui-field__mark" aria-hidden="true">${word}</span></`;

describe("kit markup", () => {
  it("shows status as a dot plus the colored word", () => {
    const html = renderToStaticMarkup(<StatusDot tone="error" label="Failed" />);
    expect(html).toContain("ui-tone--error");
    expect(html).toContain("Failed");
  });

  it("exposes switches with their state", () => {
    const html = renderToStaticMarkup(<Switch checked label="Docs" onChange={() => undefined} />);
    expect(html).toContain('role="switch"');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('aria-label="Docs"');
  });

  it("labels the control and prefers the error over the hint", () => {
    const html = renderToStaticMarkup(
      <Field label="Email" hint="We never share it" error="Required">
        {(id) => <Input id={id} />}
      </Field>,
    );
    const id = /for="([^"]+)"/.exec(html)?.[1];
    expect(id).toBeTruthy();
    expect(html).toContain(`id="${id}"`);
    expect(html).toContain("Required");
    expect(html).not.toContain("We never share it");
  });

  it("marks a form field Required or Optional inside its label, as the shared form does, and a filter neither", () => {
    for (const wrapped of [false, true]) {
      const close = wrapped ? "span>" : "label>";
      expect(amountField(true, wrapped)).toContain(`${markedAmount("Required")}${close}`);
      expect(amountField(false, wrapped)).toContain(`${markedAmount("Optional")}${close}`);
      expect(amountField(undefined, wrapped)).toContain(`>Amount</${close}`);
      expect(amountField(undefined, wrapped)).not.toContain("ui-field__mark");
    }
  });

  it("renders the empty slot instead of an empty table", () => {
    const html = renderToStaticMarkup(
      <Table columns={[]} rows={[]} rowKey={() => ""} empty={<p>Nothing yet</p>} />,
    );
    expect(html).toBe("<p>Nothing yet</p>");
  });
});

describe("table cards on a phone", () => {
  const columns = [
    { key: "pick", header: <input type="checkbox" aria-label="Select all" />, compact: true, render: () => <input type="checkbox" /> },
    { key: "name", header: "Name", render: (row: { name: string }) => row.name },
    { key: "size", header: <b>Size</b>, label: "Size", align: "right" as const, render: () => "3" },
    { key: "act", header: <span>Actions</span>, render: () => "x" },
  ];

  it("titles the card with the first full-width column and labels the rest", () => {
    const html = renderToStaticMarkup(<Table columns={columns} rows={[{ name: "Ada" }]} rowKey={(row) => row.name} />);
    expect(html).toContain('class="ui-table ui-table--cards"');
    expect(html).toContain('<td class="ui-cell--compact"><input type="checkbox"/></td>');
    expect(html).toContain('<td class="ui-cell--lead" data-label="Name">Ada</td>');
    expect(html).toContain('<td class="ui-align-right" data-label="Size">3</td>');
    expect(html).toContain("<td>x</td>");
  });

  it("can keep a sideways-scrolling table", () => {
    const html = renderToStaticMarkup(<Table columns={columns} rows={[{ name: "Ada" }]} rowKey={(row) => row.name} phone="scroll" />);
    expect(html).toContain('class="ui-table"');
    expect(html).not.toContain("ui-table--cards");
  });
});

describe("commands for a terminal or an agent", () => {
  it("sit folded under their own line, each with a copy button", async () => {
    const { FromCode } = await import("./fromCode");
    const html = renderToStaticMarkup(<FromCode cli="omzero erp approvals-list" mcp="erp_approvals_list" />);
    expect(html).toMatch(/^<details class="ui-from-code">/);
    expect(html).toContain("<code>omzero erp approvals-list</code>");
    expect(html.match(/>Copy</g)?.length).toBe(2);
    const lock = renderToStaticMarkup(<FromCode summary="If everyone is locked out" cli="omzero server google-lock-off" open />);
    expect(lock).toContain("<details class=\"ui-from-code\" open=\"\">");
    expect(lock).toContain("If everyone is locked out");
    expect(lock.match(/>Copy</g)?.length).toBe(1);
  });
});
