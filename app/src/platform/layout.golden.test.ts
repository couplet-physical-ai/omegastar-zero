// The shared layout golden (contract/ui/layout-golden.json), which the server runs through its own handlers
// (server/src/modules/platform/layout/golden.test.ts). The app is handed only what reaches the caller
// (`selected`), so each case goes through the live app's pipeline, as platform/nav.ts runs it.
import { describe, expect, it } from "vitest";

import golden from "../../../contract/ui/layout-golden.json";
import { audienceMatches, inputOverlays, pluginOverlays, resolve } from "./layout";
import type {
  Audience,
  Layout,
  LayoutNode,
  LayoutOp,
  LayoutWarning,
  OverlayInput,
  OverlayScope,
  PluginContributes,
  PluginInput,
} from "./types";

interface Case {
  name: string;
  actor: { email: string; roles: string[]; groups: string[] };
  overlays: { slug: string; scope: OverlayScope; audience?: Partial<Audience>; locked?: boolean; ops: LayoutOp[] }[];
  plugins: { id: string; contributes: PluginContributes }[];
  selected: { overlays: string[]; plugins: string[] };
  resolved: Resolved;
}

interface Resolved {
  global: LayoutNode[];
  spaces: LayoutNode[];
  pages: Record<string, LayoutNode>;
  warnings: LayoutWarning[];
}

const GOLDEN = golden as unknown as { base: Layout; cases: Case[] };

const NOBODY: Audience = { everyone: false, people: [], roles: [], groups: [] };

/** A node as the server writes it: serde leaves out false flags, empty lists and empty props. */
function wire(node: LayoutNode): LayoutNode {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (value === undefined || value === null || value === false) continue;
    if (Array.isArray(value)) {
      if (value.length > 0) out[key] = value.map(wire);
    } else if (key !== "props" || Object.keys(value as object).length > 0) {
      out[key] = value;
    }
  }
  return out as unknown as LayoutNode;
}

function run(c: Case): Resolved {
  const overlays: OverlayInput[] = c.overlays
    .filter((o) => c.selected.overlays.includes(o.slug))
    .map((o) => ({ slug: o.slug, scope: o.scope, revision: 1, locked: o.locked ?? false, ops: o.ops }));
  const plugins: PluginInput[] = c.plugins
    .filter((p) => c.selected.plugins.includes(p.id))
    .map((p) => ({
      id: p.id,
      version: "1.0.0",
      digest: "0".repeat(64),
      remote: { name: p.id.replace(/[.-]/g, "_"), entry: "remoteEntry.js" },
      exposes: {},
      contributes: p.contributes,
      settings: {},
      status: "installed",
    }));
  const out = resolve(structuredClone(GOLDEN.base), [...inputOverlays(overlays), ...pluginOverlays(plugins)]);
  return {
    global: out.global.map(wire),
    spaces: out.spaces.map(wire),
    pages: Object.fromEntries(Object.entries(out.pages).map(([id, page]) => [id, wire(page)])),
    warnings: out.warnings,
  };
}

describe("layout golden", () => {
  it("has cases", () => {
    expect(GOLDEN.cases.length).toBeGreaterThan(0);
  });

  for (const c of GOLDEN.cases) {
    it(c.name, () => {
      const reached = c.overlays
        .filter((o) => o.scope === "audience" && audienceMatches({ ...NOBODY, ...o.audience }, c.actor))
        .map((o) => o.slug);
      const chosen = c.overlays.filter((o) => o.scope === "audience" && c.selected.overlays.includes(o.slug));
      expect(reached).toEqual(chosen.map((o) => o.slug));
      expect(run(c)).toEqual(c.resolved);
    });
  }
});
