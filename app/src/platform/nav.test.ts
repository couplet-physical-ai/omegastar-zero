import { describe, expect, it } from "vitest";

import { spacesOf } from "./nav";
import { pagePath } from "./sdk";
import { boardPlugin, platformWith, pluginWithSpace, procurePlugin } from "./testing";

const groups = (...plugins: ReturnType<typeof procurePlugin>[]) => {
  const { layout } = platformWith(plugins);
  return spacesOf(layout, plugins).map((space) => [space.id, space.group]);
};

/** A plugin whose one space has this `group` flag; its space id is the plugin id with `-` for `.`. */
const flagged = (id: string, group: boolean | null) => pluginWithSpace(id, { id: id.replaceAll(".", "-"), name: id, home: "main", group }, ["Main"]);

describe("spacesOf", () => {
  it("lists a space's pages in nav order, its home first", () => {
    const plugins = [procurePlugin()];
    const [space] = spacesOf(platformWith(plugins).layout, plugins);
    expect(space?.title).toBe("Procurement");
    expect(space?.icon).toBe("box");
    expect(space?.path).toBe(pagePath("plugin:service.procure/home"));
    expect(space?.items.map((item) => [item.label, item.path])).toEqual([
      ["Home", pagePath("plugin:service.procure/home")],
      ["Requests", pagePath("plugin:service.procure/requests")],
      ["Approvals", pagePath("plugin:service.procure/approvals")],
    ]);
  });

  it("makes a service module's space a group, and keeps another plugin's space a list, when the manifest is silent", () => {
    expect(groups(procurePlugin(), boardPlugin())).toEqual([
      ["procure", true],
      ["board", false],
    ]);
  });

  it("follows the manifest's group flag either way", () => {
    expect(groups(flagged("service.hello", false), flagged("acme.board", true), flagged("acme.notes", null))).toEqual([
      ["service-hello", false],
      ["acme-board", true],
      ["acme-notes", false],
    ]);
  });

  it("keeps base-layout spaces and spaces without their plugin lists", () => {
    const plugins = [procurePlugin()];
    const { layout } = platformWith(plugins);
    expect(spacesOf(layout).map((space) => space.group)).toEqual([false]);
    expect(spacesOf(layout, [{ ...procurePlugin(), status: "dismissed" }]).map((space) => space.group)).toEqual([false]);
  });
});
