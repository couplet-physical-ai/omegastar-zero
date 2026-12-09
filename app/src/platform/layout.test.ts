import { describe, expect, it } from "vitest";

import {
  audienceMatches,
  describeAudience,
  emptyLayout,
  inputOverlays,
  navAddress,
  parseAddress,
  pluginOverlays,
  resolve,
  sectionAddress,
} from "./layout";
import type { Layout, PluginInput } from "./types";

function base(): Layout {
  return {
    ...emptyLayout("test-1"),
    spaces: [
      { id: "work", title: "Work", nav: [{ id: "tasks", label: "Tasks", page: "tasks" }, { id: "notes", label: "Notes", page: "notes" }] },
      { id: "ops", title: "Ops", nav: [] },
    ],
    pages: {
      tasks: { id: "tasks", title: "Tasks", sections: [{ id: "list", component: "os.table" }, { id: "form", component: "os.form" }] },
      notes: { id: "notes", title: "Notes" },
    },
  };
}

const ids = (xs: { id: string }[] | undefined) => (xs ?? []).map((x) => x.id);

describe("parseAddress", () => {
  it("parses roots, nodes and encoded ids", () => {
    expect(parseAddress("space")).toEqual({ root: "space", path: [] });
    expect(parseAddress("global/nav:home")).toEqual({ root: "global", path: [{ kind: "nav", id: "home" }] });
    expect(parseAddress("page:plugin%3Ax%2Fy/section:a")).toEqual({
      root: "page",
      path: [
        { kind: "page", id: "plugin:x/y" },
        { kind: "section", id: "a" },
      ],
    });
    expect(navAddress("work", "tasks")).toBe("space:work/nav:tasks");
    expect(sectionAddress("plugin:x/y", "a")).toBe("page:plugin%3Ax%2Fy/section:a");
  });

  it.each(["", "nav:x", "space/nav:x", "space:", "space:Bad", "space:x/:y", "space:x/nav:%E0", "page/x"])(
    "refuses %j",
    (text) => {
      expect(parseAddress(text)).toBeNull();
    },
  );
});

describe("resolve", () => {
  it("leaves the base alone and returns it unchanged without overlays", () => {
    const b = base();
    const out = resolve(b, []);
    expect(out).toEqual({ ...b, pages: b.pages });
    expect(out.spaces).not.toBe(b.spaces);
  });

  it("hides, shows and renames", () => {
    const b = base();
    const out = resolve(b, [
      {
        overlay: "org",
        ops: [
          { op: "hide", target: "space:work/nav:notes" },
          { op: "set", target: "space:work", values: { title: "Team", props: { a: { b: 1, c: 2 } } } },
          { op: "set", target: "space:work", values: { props: { a: { c: null } } } },
          { op: "hide", target: "page:notes" },
          { op: "show", target: "page:notes" },
        ],
      },
    ]);
    expect(out.spaces[0]?.title).toBe("Team");
    expect(out.spaces[0]?.props).toEqual({ a: { b: 1 } });
    expect(out.spaces[0]?.nav?.[1]?.hidden).toBe(true);
    expect(out.pages.notes?.hidden).toBe(false);
    expect(out.warnings).toEqual([]);
    expect(b.spaces[0]?.title).toBe("Work");
  });

  it("moves within a list and across containers of the same kind", () => {
    const out = resolve(base(), [
      {
        overlay: "org",
        ops: [
          { op: "move", target: "space:ops", index: 0 },
          { op: "move", target: "space:work/nav:notes", before: "tasks" },
          { op: "move", target: "page:tasks/section:list", after: "form" },
          { op: "move", target: "space:work/nav:tasks", parent: "space:ops" },
        ],
      },
    ]);
    expect(ids(out.spaces)).toEqual(["ops", "work"]);
    expect(ids(out.spaces[1]?.nav)).toEqual(["notes"]);
    expect(ids(out.spaces[0]?.nav)).toEqual(["tasks"]);
    expect(ids(out.pages.tasks?.sections)).toEqual(["form", "list"]);
  });

  it("adds nodes, idempotently, and removes only what overlays added", () => {
    const add = { op: "add" as const, parent: "space:work", node: { id: "new", label: "New", page: "notes" }, index: 1 };
    const out = resolve(base(), [
      {
        overlay: "org",
        ops: [
          add,
          { ...add, node: { id: "new", label: "Renamed" }, index: undefined },
          { op: "add", parent: "space", node: { id: "extra", title: "Extra", nav: [{ id: "x", label: "X", page: "p" }] } },
          { op: "add", parent: "page", node: { id: "p", title: "P", source: "config" } },
          { op: "add", parent: "page:p", node: { id: "s", component: "os.table" } },
          { op: "remove", target: "space:work/nav:tasks" },
          { op: "remove", target: "space:extra/nav:x" },
        ],
      },
    ]);
    expect(ids(out.spaces[0]?.nav)).toEqual(["tasks", "new", "notes"]);
    expect(out.spaces[0]?.nav?.[1]?.label).toBe("Renamed");
    expect(out.spaces[0]?.nav?.[0]?.hidden).toBe(true);
    expect(ids(out.spaces[2]?.nav)).toEqual([]);
    expect(out.pages.p?.sections).toEqual([{ id: "s", component: "os.table", kind: "section" }]);
    expect(out.warnings).toEqual([]);
  });

  it("moves an existing node when an add names it with a placement", () => {
    const out = resolve(base(), [
      { overlay: "org", ops: [{ op: "add", parent: "space:work", node: { id: "notes", label: "N" }, index: 0 }] },
    ]);
    expect(ids(out.spaces[0]?.nav)).toEqual(["notes", "tasks"]);
    expect(out.spaces[0]?.nav?.[0]?.label).toBe("N");
  });

  it("deletes an added page and an added space", () => {
    const out = resolve(base(), [
      {
        overlay: "org",
        ops: [
          { op: "add", parent: "page", node: { id: "p", title: "P" } },
          { op: "add", parent: "space", node: { id: "s", title: "S" } },
          { op: "remove", target: "page:p" },
          { op: "remove", target: "space:s" },
        ],
      },
    ]);
    expect(Object.keys(out.pages)).toEqual(["notes", "tasks"]);
    expect(ids(out.spaces)).toEqual(["work", "ops"]);
  });

  it("skips ops that cannot apply, with a warning each", () => {
    const out = resolve(base(), [
      {
        overlay: "org",
        ops: [
          { op: "hide", target: "space:nope" },
          { op: "add", parent: "space:nope", node: { id: "a" } },
          { op: "hide", target: "page:tasks/nav:list" },
          { op: "move", target: "space:work/nav:tasks", parent: "page:tasks" },
          { op: "move", target: "page:tasks", index: 0 },
          { op: "add", parent: "space:work", node: { id: "z", label: "Z" }, before: "missing" },
          { op: "add", parent: "space:work", node: { id: "Bad Id" } },
          { op: "hide", target: "bogus" },
          { op: "move", target: "space:work/nav:tasks", parent: "space:ops", after: "gone" },
          { op: "set", target: "space:x", values: { title: "x" } },
        ],
      },
    ]);
    expect(out.warnings.map((w) => [w.op, w.code])).toEqual([
      [0, "target_missing"],
      [1, "parent_missing"],
      [2, "kind_mismatch"],
      [3, "kind_mismatch"],
      [4, "kind_mismatch"],
      [5, "anchor_missing"],
      [6, "invalid_op"],
      [7, "invalid_op"],
      [8, "anchor_missing"],
      [9, "target_missing"],
    ]);
    expect(out.warnings[1]).toEqual({ overlay: "org", op: 1, code: "parent_missing", target: "space:nope" });
    expect(ids(out.spaces[0]?.nav)).toEqual(["notes", "z"]);
  });

  it("refuses a move into a list that already holds that id", () => {
    const b = base();
    b.spaces[1]!.nav = [{ id: "tasks", label: "Other" }];
    const out = resolve(b, [{ overlay: "org", ops: [{ op: "move", target: "space:work/nav:tasks", parent: "space:ops" }] }]);
    expect(out.warnings.map((w) => w.code)).toEqual(["id_conflict"]);
  });

  it("keeps a locked hide against the person's own show", () => {
    const out = resolve(base(), [
      { overlay: "org", locked: true, ops: [{ op: "hide", target: "space:work" }] },
      {
        overlay: "person-1",
        person: true,
        ops: [
          { op: "show", target: "space:work" },
          { op: "show", target: "space:work/nav:tasks" },
          { op: "hide", target: "space:ops" },
        ],
      },
    ]);
    expect(out.spaces[0]?.hidden).toBe(true);
    expect(out.spaces[0]?.locked).toBe(true);
    expect(out.spaces[1]?.hidden).toBe(true);
    expect(out.spaces[1]?.locked).toBeUndefined();
    expect(out.warnings.map((w) => [w.overlay, w.op, w.code])).toEqual([
      ["person-1", 0, "locked"],
      ["person-1", 1, "locked"],
    ]);
  });

  it("lets a later unlocked overlay show what an unlocked one hid", () => {
    const out = resolve(base(), [
      { overlay: "org", ops: [{ op: "hide", target: "page:tasks/section:list" }] },
      { overlay: "person-1", person: true, ops: [{ op: "show", target: "page:tasks/section:list" }] },
    ]);
    expect(out.pages.tasks?.sections?.[0]?.hidden).toBe(false);
    expect(out.warnings).toEqual([]);
  });

  it("marks locked pages and sections", () => {
    const out = resolve(base(), [
      { overlay: "org", locked: true, ops: [{ op: "hide", target: "page:notes" }, { op: "hide", target: "page:tasks/section:form" }] },
    ]);
    expect(out.pages.notes?.locked).toBe(true);
    expect(out.pages.tasks?.sections?.[1]?.locked).toBe(true);
    expect(out.pages.tasks?.locked).toBeUndefined();
  });
});

describe("inputOverlays", () => {
  it("marks the person scope and keeps locks", () => {
    expect(
      inputOverlays([
        { slug: "org", scope: "org", revision: 1, locked: true, ops: [] },
        { slug: "person-1", scope: "person", revision: 2, locked: true, ops: [] },
      ]),
    ).toEqual([
      { overlay: "org", ops: [], person: false, locked: true },
      { overlay: "person-1", ops: [], person: true, locked: true },
    ]);
  });
});

describe("pluginOverlays", () => {
  const plugin: PluginInput = {
    id: "acme.board",
    version: "1.0.0",
    digest: "d",
    remote: { name: "acme_board", entry: "/remoteEntry.js" },
    exposes: { "./Board": { kind: "page" } },
    contributes: {
      spaces: [{ id: "board", name: "Board", icon: "grid", home: "main", index: 0 }],
      pages: [{ id: "main", title: "Main board", component: "./Board" }],
      nav: [{ space: "board", page: "main", label: "Main" }],
    },
    settings: {},
    status: "installed",
  };

  it("turns contributions into a space, a page and a nav entry", () => {
    const out = resolve(base(), pluginOverlays([plugin]));
    expect(out.warnings).toEqual([]);
    expect(out.spaces[0]).toMatchObject({ id: "board", title: "Board", icon: "grid", home: "plugin:acme.board/main" });
    expect(out.spaces[0]?.nav).toEqual([{ id: "acme.board.main", label: "Main", page: "plugin:acme.board/main" }]);
    expect(out.pages["plugin:acme.board/main"]).toEqual({
      id: "plugin:acme.board/main",
      title: "Main board",
      source: "plugin",
      plugin: "acme.board",
      component: "plugin:acme.board/Board",
    });
  });

  it("skips dismissed plugins", () => {
    expect(pluginOverlays([{ ...plugin, status: "dismissed" }])).toEqual([]);
  });
});

describe("audiences", () => {
  const who = { email: "Ana@Example.com", roles: ["member"], groups: ["Design"] };
  const none = { everyone: false, people: [], roles: [], groups: [] };

  it("matches by everyone, email, role or group, ignoring case", () => {
    expect(audienceMatches({ ...none, everyone: true }, who)).toBe(true);
    expect(audienceMatches({ ...none, people: [" ana@example.com"] }, who)).toBe(true);
    expect(audienceMatches({ ...none, roles: ["MEMBER"] }, who)).toBe(true);
    expect(audienceMatches({ ...none, groups: ["design"] }, who)).toBe(true);
    expect(audienceMatches({ ...none, people: ["bo@example.com"], roles: ["admin"], groups: ["ops"] }, who)).toBe(false);
    expect(audienceMatches(none, who)).toBe(false);
  });

  it("describes who it reaches", () => {
    expect(describeAudience({ ...none, everyone: true, roles: ["x"] })).toBe("Everyone");
    expect(describeAudience({ ...none, roles: ["admin"], groups: ["ops"], people: ["a@b.c"] })).toBe("role admin, group ops, a@b.c");
    expect(describeAudience(none)).toBe("Nobody yet");
  });
});
