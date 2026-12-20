import { describe, expect, test } from "bun:test";

import { ADDONS, entries, image, newerPin } from "./catalog.ts";

function marks(installed: string[]): [string, boolean][] {
  return entries(installed).map((entry) => [entry.id, entry.installed]);
}

describe("catalog", () => {
  test("a_catalog_id_names_its_image_and_anything_else_stays", () => {
    expect(image("procure")).toBe("ghcr.io/couplet-physical-ai/omz-procure:0.2.4");
    expect(image("registry.test/procure:1")).toBe("registry.test/procure:1");
    expect(image("procurement")).toBe("procurement");
  });

  test("an_older_tag_of_an_add_on_moves_to_the_pin", () => {
    const pin = ADDONS[0]?.image as string;
    expect(newerPin("ghcr.io/couplet-physical-ai/omz-procure:0.2.0")).toBe(pin);
    expect(newerPin(pin)).toBeNull();
    expect(newerPin("registry.test/omz-procure:0.2.0")).toBeNull();
    expect(newerPin("ghcr.io/couplet-physical-ai/omz-procure")).toBe(pin);
  });

  test("entries_say_which_add_ons_are_installed", () => {
    expect(marks([])).toEqual([["procure", false]]);
    expect(marks(["hello", "procure"])).toEqual([["procure", true]]);
    expect(marks(["procurement"])).toEqual([["procure", false]]);
  });

  test("the_catalog_lists_add_ons_and_marks_the_installed_ones", () => {
    const [entry] = entries([]);
    expect(Object.keys(entry ?? {})).toEqual([
      "id",
      "name",
      "summary",
      "image",
      "license",
      "source",
      "revision",
      "installed",
    ]);
    expect(entry?.image).toBe("ghcr.io/couplet-physical-ai/omz-procure:0.2.4");
    expect(entry?.source).toBe("openprocure");
    expect(entry?.revision).toBe("3fe9787b3fc8e968ea3e69430a6c44b44b26d29d");
    expect(entries(["procure"])[0]?.installed).toBe(true);
  });
});
