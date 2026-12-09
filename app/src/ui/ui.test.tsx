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
