// @vitest-environment jsdom
import "../testing/setup";
import { describe, expect, it } from "vitest";
import { getSchema } from "@tiptap/core";
import { Node } from "@tiptap/pm/model";
import { buildExtensions } from "./extensions";
import { pmSchema } from "../../schema/pm";
import every from "../../../../../../contract/docs/schema/fixtures/every-node.json";

const attrDefaults = (attrs: Record<string, { default?: unknown }> | undefined) =>
  Object.fromEntries(Object.entries(attrs ?? {}).map(([k, v]) => [k, v.default]));

describe("Tiptap extensions mirror schema.json exactly", () => {
  const live = getSchema(buildExtensions());
  const canon = pmSchema();

  it("has the same node and mark names, in the same order", () => {
    const blocks = (s: typeof live) => Object.keys(s.nodes).filter((n) => n !== "text" && n !== "doc");
    expect(blocks(live)).toEqual(blocks(canon));
    expect(Object.keys(live.marks)).toEqual(Object.keys(canon.marks));
  });

  it("has the same content, groups, flags and attr defaults per node", () => {
    for (const [name, type] of Object.entries(canon.nodes)) {
      const l = live.nodes[name];
      expect(l, name).toBeTruthy();
      expect([name, l!.spec.content ?? ""]).toEqual([name, type.spec.content ?? ""]);
      expect([name, l!.spec.group ?? ""]).toEqual([name, type.spec.group ?? ""]);
      expect([name, !!l!.spec.inline, !!l!.spec.atom, !!l!.spec.code]).toEqual([name, !!type.spec.inline, !!type.spec.atom, !!type.spec.code]);
      expect([name, l!.spec.marks]).toEqual([name, type.spec.marks]);
      expect([name, attrDefaults(l!.spec.attrs)]).toEqual([name, attrDefaults(type.spec.attrs)]);
    }
  });

  it("has the same attrs and exclusion rules per mark", () => {
    for (const [name, type] of Object.entries(canon.marks)) {
      const l = live.marks[name];
      expect([name, attrDefaults(l!.spec.attrs)]).toEqual([name, attrDefaults(type.spec.attrs)]);
      const ex = (s: string | undefined, self: string) => (s === undefined ? [self] : s === "_" ? ["_"] : s.split(" ").sort());
      expect([name, ex(l!.spec.excludes, name)]).toEqual([name, ex(type.spec.excludes, name)]);
      expect([name, l!.spec.inclusive ?? true]).toEqual([name, type.spec.inclusive ?? true]);
    }
  });

  it("accepts the every-node fixture", () => {
    Node.fromJSON(live, every).check();
  });
});
