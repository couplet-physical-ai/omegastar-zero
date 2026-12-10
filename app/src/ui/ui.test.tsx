import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Field, Input, Switch } from "./controls";
import { StatusDot, initials } from "./feedback";
import { Table } from "./layout";

describe("initials", () => {
  it.each([
    ["Ada Lovelace", "AL"],
    ["ada", "A"],
    ["grace brewster hopper", "GH"],
    ["ada.lovelace@example.com", "AC"],
    ["  ", "?"],
  ])("%s → %s", (name, expected) => {
    expect(initials(name)).toBe(expected);
  });
});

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
