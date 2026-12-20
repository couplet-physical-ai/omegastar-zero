import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { fromJson, type PluginInput, PluginInputSchema } from "../plugins/model.ts";
import { LayoutOpSchema, LayoutSchema, serializeLayout } from "./model.ts";
import type { Layout, LayoutOp } from "./model.ts";
import { parseAddress, pluginLayer, resolve } from "./resolve.ts";
import type { Layer } from "./resolve.ts";

// Test JSON is indexed freely, as serde_json's `Value` is.
type Json = any;

/** `serde_json::from_value(json!(…)).unwrap()`, through core's serde layer. */
function base(): Layout {
  return fromJson(LayoutSchema, {
    schema: "omegastar-layout/1",
    revision: "1",
    base: "stored-1",
    global: [{ id: "home", page: "home" }],
    spaces: [
      { id: "ops", title: "Ops", nav: [{ id: "tasks", page: "tasks" }, { id: "board", page: "board" }] },
      { id: "sales", title: "Sales", nav: [{ id: "leads", page: "leads" }] },
    ],
    pages: {
      tasks: {
        id: "tasks",
        title: "Tasks",
        sections: [
          { id: "list", kind: "section", component: "os.table", props: { api: "parts", view: { dense: true } } },
          { id: "side", kind: "column", children: [{ id: "note", kind: "section" }] },
        ],
      },
      board: { id: "board", title: "Board" },
      home: { id: "home", title: "Home" },
      leads: { id: "leads", title: "Leads" },
    },
    warnings: [{ overlay: "base", op: 0, code: "kept", target: "x" }],
  });
}

function layer(name: string, ops: unknown): Layer {
  return { overlay: name, ops: fromJson(z.array(LayoutOpSchema), ops), person: false, locked: false };
}

function person(ops: unknown): Layer {
  return { ...layer("me", ops), person: true };
}

function locked(name: string, ops: unknown): Layer {
  return { ...layer(name, ops), locked: true };
}

/** `serde_json::to_value`: the serialized layout as JSON. */
function toValue(layout: Layout): Json {
  return JSON.parse(JSON.stringify(serializeLayout(layout)));
}

function run(layers: Layer[]): Json {
  return toValue(resolve(base(), layers));
}

function ids(list: Json): string[] {
  return (list as Json[]).map((n) => n.id as string);
}

/** The warnings an overlay's ops produced, as `[op, code]`. */
function warned(out: Json): [number, string][] {
  return (out.warnings as Json[]).slice(1).map((w) => [w.op as number, w.code as string]);
}

function plugin(status: string): PluginInput {
  return fromJson(PluginInputSchema, {
    id: "acme.board",
    version: "1.0.0",
    digest: "d",
    status,
    settings: {},
    remote: { name: "acme_board", entry: "/plugins/acme.board/remoteEntry.js" },
    exposes: { "./Board": { kind: "page" } },
    contributes: {
      spaces: [{ id: "acme", name: "Acme", icon: "box", home: "main", index: 0 }],
      pages: [{ id: "main", title: "Board", icon: "grid", component: "./Board" }],
      nav: [
        { space: "acme", page: "main" },
        { space: "ops", page: "main", label: "Acme", icon: "star", index: 0 },
      ],
    },
  });
}

describe("layout::resolve", () => {
  test("addresses_name_roots_and_escaped_segments", () => {
    const good: [string, number][] = [
      ["global", 0],
      ["space", 0],
      ["page", 0],
      ["global/nav:home", 1],
      ["space:ops/nav:tasks", 2],
      ["page:plugin%3Aacme.board%2Fmain/section:list", 2],
    ];
    for (const [text, depth] of good) {
      expect(parseAddress(text)?.path.length, text).toBe(depth);
    }
    const kinds = ["tab_1", "a-b", "z9", "k".repeat(32)].map((k) => `page:tasks/${k}:x`);
    for (const text of kinds) {
      expect(parseAddress(text)?.path[1]?.kind, text).toBe(text.split(/[/:]/)[2] as string);
    }
    const badKinds = ["1a", "aB", "a.b", "_a", "k".repeat(33)].map((k) => `page:tasks/${k}:x`);
    for (const text of badKinds) {
      expect(parseAddress(text), text).toBeNull();
    }
    const escaped = parseAddress("page:plugin%3aacme.board%2Fmain");
    expect(escaped?.path[0]?.id).toBe("plugin:acme.board/main");
    const bad = [
      "",
      "space/nav:x",
      "page/x",
      "nav:x",
      "space:Ops",
      "space:",
      ":x",
      "space:a%2",
      "space:a%zz",
      "Space:a",
      "space:a/nav:",
    ];
    for (const text of bad) {
      expect(parseAddress(text), text).toBeNull();
    }
  });

  test("hide_show_and_set_change_nodes_in_place", () => {
    const stored = base();
    const out = toValue(
      resolve(stored, [
        layer("org", [
          { op: "hide", target: "space:sales" },
          { op: "hide", target: "space:ops/nav:board" },
          { op: "show", target: "space:ops/nav:board" },
          { op: "set", target: "page:tasks", values: { title: "To do", icon: "check" } },
          {
            op: "set",
            target: "page:tasks/section:list",
            values: { props: { api: null, view: { wide: 1 }, rows: 5 }, params: { q: "x" } },
          },
          { op: "hide", target: "page:tasks/column:side/section:note" },
        ]),
      ]),
    );
    expect([out.spaces[1].hidden, out.spaces[0].nav[1].hidden]).toEqual([true, undefined]);
    expect([out.pages.tasks.title, out.pages.tasks.icon]).toEqual(["To do", "check"]);
    const list = out.pages.tasks.sections[0];
    expect(list.props).toEqual({ view: { dense: true, wide: 1 }, rows: 5 });
    expect(list.params).toEqual({ q: "x" });
    expect(out.pages.tasks.sections[1].children[0].hidden).toBe(true);
    expect(warned(out)).toEqual([]);
    expect(out.warnings[0].code).toBe("kept");
    expect(toValue(base()).spaces[1].hidden).toBeUndefined();
    // The base the layers applied to is left as it was.
    expect(toValue(stored)).toEqual(toValue(base()));
  });

  test("add_places_new_nodes_and_updates_existing_ones", () => {
    const out = run([
      layer("org", [
        { op: "add", parent: "space:ops", node: { id: "first", page: "home" }, index: -3 },
        { op: "add", parent: "space:ops", node: { id: "mid", page: "home" }, after: "tasks" },
        { op: "add", parent: "space:ops", node: { id: "pre", page: "home" }, before: "board" },
        { op: "add", parent: "space:ops", node: { id: "last", page: "home" }, index: 99 },
        { op: "add", parent: "space:ops", node: { id: "lost", page: "home" }, before: "nope" },
        { op: "add", parent: "space:ops", node: { id: "tasks", label: "Todo", props: { badge: 2 } } },
        { op: "add", parent: "space:ops", node: { id: "board" }, index: 0 },
        { op: "add", parent: "page", node: { id: "new", title: "New", sections: [{ id: "s" }] } },
        { op: "add", parent: "page", node: { id: "home", title: "Start" } },
        { op: "add", parent: "page:tasks", node: { id: "chart" } },
        { op: "add", parent: "space", node: { id: "hr", title: "HR" }, index: 1 },
        { op: "add", parent: "global", node: { id: "help", page: "home" } },
      ]),
    ]);
    const ops = out.spaces[0].nav;
    expect(ids(ops)).toEqual(["board", "first", "tasks", "mid", "pre", "last", "lost"]);
    expect([ops[2].label, ops[2].props]).toEqual(["Todo", { badge: 2 }]);
    expect(warned(out)).toEqual([[4, "anchor_missing"]]);
    expect(out.pages.new.sections[0].id).toBe("s");
    expect(out.pages.home.title).toBe("Start");
    expect(out.pages.tasks.sections[2]).toEqual({ id: "chart", kind: "section" });
    expect([ids(out.spaces), ids(out.global)]).toEqual([
      ["ops", "hr", "sales"],
      ["home", "help"],
    ]);
  });

  test("re_adding_a_node_moves_it_only_when_placed", () => {
    const cases: [Record<string, unknown>, string[]][] = [
      [{ node: { id: "board" }, before: "tasks" }, ["board", "tasks"]],
      [{ node: { id: "tasks" }, after: "board" }, ["board", "tasks"]],
      [{ node: { id: "board" }, index: 0 }, ["board", "tasks"]],
      [{ node: { id: "board" } }, ["tasks", "board"]],
    ];
    for (const [fields, want] of cases) {
      const op = { ...fields, op: "add", parent: "space:ops" };
      const out = run([layer("org", [op])]);
      expect(ids(out.spaces[0].nav), JSON.stringify(op)).toEqual(want);
    }
  });

  test("move_reorders_and_reparents_within_a_level", () => {
    const out = run([
      layer("org", [
        { op: "move", target: "space:ops/nav:board", index: 0 },
        { op: "move", target: "space:ops/nav:tasks", parent: "space:sales", after: "leads" },
        { op: "move", target: "space:sales", before: "ops" },
        { op: "move", target: "page:tasks/section:list", parent: "page:tasks/column:side", index: 0 },
        { op: "move", target: "space:ops/nav:board", parent: "page:tasks" },
        { op: "move", target: "page:board" },
        { op: "move", target: "page:tasks/column:side", parent: "page:tasks/column:side" },
        { op: "move", target: "space:sales/nav:leads", parent: "space:ops" },
        { op: "move", target: "space:ops/nav:board", parent: "space:sales" },
        { op: "move", target: "space:sales/nav:board", after: "nope" },
      ]),
    ]);
    expect(ids(out.spaces)).toEqual(["sales", "ops"]);
    expect(ids(out.spaces[0].nav)).toEqual(["tasks", "board"]);
    expect(ids(out.spaces[1].nav)).toEqual(["leads"]);
    expect(ids(out.pages.tasks.sections[0].children)).toEqual(["list", "note"]);
    expect(warned(out)).toEqual([
      [4, "kind_mismatch"],
      [5, "kind_mismatch"],
      [6, "invalid_op"],
      [9, "anchor_missing"],
    ]);
  });

  test("moves_keep_their_place_when_an_earlier_sibling_leaves", () => {
    const layout = base();
    const board = layout.spaces[0]?.nav[1];
    if (board !== undefined) board.nav.length = 0;
    const ops = [
      { op: "add", parent: "page:tasks", node: { id: "a", children: [{ id: "x" }] }, index: 0 },
      { op: "move", target: "page:tasks/section:a", parent: "page:tasks/column:side", index: 0 },
      { op: "move", target: "page:tasks/column:side/section:a/section:x", parent: "page:tasks/column:side" },
      { op: "add", parent: "space:ops", node: { id: "clash", page: "home" } },
      { op: "add", parent: "space:sales", node: { id: "clash", page: "home" } },
      { op: "move", target: "space:ops/nav:clash", parent: "space:sales" },
    ];
    const out = toValue(resolve(layout, [layer("org", ops)]));
    const side = out.pages.tasks.sections[1];
    expect(ids(out.pages.tasks.sections)).toEqual(["list", "side"]);
    expect(ids(side.children)).toEqual(["a", "note", "x"]);
    expect(warned(out)).toEqual([[5, "id_conflict"]]);
  });

  test("remove_deletes_added_nodes_and_hides_the_rest", () => {
    const out = run([
      layer("org", [
        { op: "add", parent: "space:ops", node: { id: "extra", page: "home" } },
        { op: "add", parent: "page", node: { id: "scratch", sections: [{ id: "s" }] } },
        { op: "remove", target: "space:ops/nav:extra" },
        { op: "remove", target: "page:scratch/section:s" },
        { op: "remove", target: "page:scratch" },
        { op: "remove", target: "space:ops/nav:tasks" },
        { op: "remove", target: "page:board" },
        { op: "remove", target: "space:ops/nav:extra" },
      ]),
    ]);
    expect(ids(out.spaces[0].nav)).toEqual(["tasks", "board"]);
    expect(out.spaces[0].nav[0].hidden).toBe(true);
    expect(out.pages.board.hidden).toBe(true);
    expect(out.pages.scratch).toBeUndefined();
    expect(warned(out)).toEqual([[7, "target_missing"]]);
  });

  test("bad_ops_become_warnings_and_the_rest_still_apply", () => {
    const out = run([
      layer("org", [
        { op: "hide", target: "space:nope" },
        { op: "hide", target: "space:ops/section:tasks" },
        { op: "hide", target: "not an address" },
        { op: "hide", target: "space" },
        { op: "add", parent: "space:nope", node: { id: "x" } },
        { op: "add", parent: "space:ops/nav:tasks", node: { id: "x" } },
        { op: "add", parent: "space:ops", node: { id: "Bad Id" } },
        { op: "add", parent: "space:ops/page:x", node: { id: "x" } },
        { op: "set", target: "page:nope", values: { title: "x" } },
        { op: "hide", target: "global/nav:home" },
      ]),
    ]);
    expect(warned(out)).toEqual([
      [0, "target_missing"],
      [1, "kind_mismatch"],
      [2, "invalid_op"],
      [3, "invalid_op"],
      [4, "parent_missing"],
      [5, "kind_mismatch"],
      [6, "invalid_op"],
      [7, "parent_missing"],
      [8, "target_missing"],
    ]);
    expect(out.warnings[5]).toEqual({ overlay: "org", op: 4, code: "parent_missing", target: "space:nope" });
    expect(out.global[0].hidden).toBe(true);
  });

  test("locked_hides_stick_against_a_persons_overlay", () => {
    const out = run([
      locked("policy", [
        { op: "hide", target: "space:sales" },
        { op: "hide", target: "page:board" },
        { op: "hide", target: "page:tasks/column:side" },
      ]),
      layer("team", [
        { op: "hide", target: "space:ops/nav:board" },
        { op: "hide", target: "page:tasks" },
      ]),
      person([
        { op: "show", target: "space:sales" },
        { op: "show", target: "space:sales/nav:leads" },
        { op: "show", target: "page:board" },
        { op: "show", target: "page:tasks/column:side/section:note" },
        { op: "show", target: "space:ops/nav:board" },
        { op: "hide", target: "space:ops/nav:tasks" },
        { op: "remove", target: "space:ops" },
      ]),
    ]);
    expect(warned(out)).toEqual([
      [0, "locked"],
      [1, "locked"],
      [2, "locked"],
      [3, "locked"],
    ]);
    const sales = out.spaces[1];
    expect([sales.hidden, sales.locked]).toEqual([true, true]);
    expect(out.pages.board.locked).toBe(true);
    const tasks = out.pages.tasks;
    expect([tasks.hidden, tasks.locked]).toEqual([true, undefined]);
    expect(out.pages.tasks.sections[1].locked).toBe(true);
    const ops = out.spaces[0];
    expect([ops.hidden, ops.locked]).toEqual([true, undefined]);
    expect([ops.nav[0].hidden, ops.nav[1].hidden]).toEqual([true, undefined]);
    const after = run([
      locked("policy", [{ op: "hide", target: "space:sales" }]),
      layer("org", [{ op: "show", target: "space:sales" }]),
      person([
        { op: "hide", target: "space:sales" },
        { op: "show", target: "space:sales" },
      ]),
    ]);
    expect([after.spaces[1].hidden, warned(after)]).toEqual([undefined, []]);
    const personLock = run([{ ...person([{ op: "hide", target: "space:sales" }]), locked: true }]);
    expect(personLock.spaces[1].locked).toBeUndefined();
  });

  test("plugin_contributions_add_spaces_pages_and_nav", () => {
    const pluginLayerOf = pluginLayer(plugin("installed"));
    expect(pluginLayerOf).not.toBeNull();
    const added = pluginLayerOf as Layer;
    expect([added.overlay, added.person, added.locked]).toEqual(["plugin:acme.board", false, false]);
    const out = run([added]);
    expect(warned(out)).toEqual([]);
    const space = out.spaces[0];
    const want = {
      id: "acme",
      title: "Acme",
      icon: "box",
      home: "plugin:acme.board/main",
      plugin: "acme.board",
      nav: [{ id: "acme.board.main", label: "main", page: "plugin:acme.board/main" }],
    };
    expect(space).toEqual(want);
    const page = {
      id: "plugin:acme.board/main",
      title: "Board",
      icon: "grid",
      component: "plugin:acme.board/Board",
      source: "plugin",
      plugin: "acme.board",
    };
    expect(out.pages["plugin:acme.board/main"]).toEqual(page);
    const entry = out.spaces[1].nav[0];
    expect([entry.label, entry.icon]).toEqual(["Acme", "star"]);
    expect(pluginLayer(plugin("dismissed"))).toBeNull();
    const ops: LayoutOp[] = (pluginLayer(plugin("update")) as Layer).ops;
    expect(ops.length).toBe(4);
  });
});
