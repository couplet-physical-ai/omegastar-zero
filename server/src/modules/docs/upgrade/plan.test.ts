import { describe, expect, test } from "bun:test";

import { Level } from "../caller.ts";
import { isValid } from "../moves/position.ts";
import { bounded, level, place, roleKey, type Shape, spaceKey } from "./plan.ts";

function taken(keys: string[]): Set<string> {
  return new Set(keys);
}

function regexOk(key: string): boolean {
  return /^[A-Z][A-Z0-9]*$/.test(key) && key.length >= 2 && key.length <= 16;
}

/** `Uuid::from_u128(n)`. */
function id(n: number): string {
  const hex = n.toString(16).padStart(32, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function live(n: number, space: number, parent: number | null, position: number): Shape {
  return { id: id(n), space_id: id(space), parent_id: parent === null ? null : id(parent), position, trashed: false };
}

function binned(n: number, space: number, parent: number | null, position: number): Shape {
  return { ...live(n, space, parent, position), trashed: true };
}

describe("upgrade::plan", () => {
  test("v1 keys become upper case team keys and never collide", () => {
    const none = new Set<string>();
    expect(spaceKey("eng-docs", none)).toBe("ENGDOCS");
    expect(spaceKey("2024-plans", none)).toBe("S2024PLANS");
    expect(spaceKey("a", none)).toBe("AX");
    expect(spaceKey("-", none)).toBe("SX");
    expect(spaceKey("", none)).toBe("SX");
    expect(spaceKey("très-long-name-of-a-space", none)).toBe("TRSLONGNAMEOFASP");
    expect(spaceKey("eng-docs", taken(["ENGDOCS"]))).toBe("ENGDOCS2");
    expect(spaceKey("eng-docs", taken(["ENGDOCS", "ENGDOCS2"]))).toBe("ENGDOCS3");
    const long = taken(["ABCDEFGHIJKLMNOP", "ABCDEFGHIJKLMNO2"]);
    expect(spaceKey("abcdefghijklmnopq", long)).toBe("ABCDEFGHIJKLMNO3");
    const full = new Set<string>();
    for (let n = 2; n <= 9; n++) full.add(`ABCDEFGHIJKLMNO${n}`);
    full.add("ABCDEFGHIJKLMNOP");
    expect(spaceKey("abcdefghijklmnop", full)).toBe("ABCDEFGHIJKLMN10");
    for (const key of ["ENGDOCS", "S2024PLANS", "AX", "ABCDEFGHIJKLMN10"]) {
      expect(regexOk(key)).toBe(true);
    }
  });

  test("read views and write edits", () => {
    expect(level("read")).toBe(Level.View);
    expect(level("write")).toBe(Level.Edit);
    expect(level("other")).toBe(Level.Edit);
  });

  test("group keys become lower case roles", () => {
    expect(roleKey(" Eng-Leads ")).toBe("role:eng-leads");
    expect(roleKey("   ")).toBeNull();
    expect(roleKey("two words")).toBeNull();
    expect(roleKey("x".repeat(255))).toBe(`role:${"x".repeat(255)}`);
    expect(roleKey("x".repeat(256))).toBeNull();
  });

  test("text is trimmed and cut by characters", () => {
    expect(bounded("  ab  ", 5)).toBe("ab");
    expect(bounded("äöü", 2)).toBe("äö");
    expect(bounded("   ", 5)).toBeNull();
    expect(bounded("abc", 3)).toBe("abc");
  });

  test("parents come first and siblings keep their order", () => {
    const pages = [
      live(5, 100, 1, 2048),
      live(4, 100, 1, 1024),
      live(1, 100, null, 2048),
      live(2, 100, null, 1024),
      live(3, 100, null, 1024),
      live(6, 200, null, 0),
      live(7, 200, 4, 0),
      live(8, 100, 99, 9),
    ];
    const [order, placed] = place(pages);
    expect(order).toEqual([id(8), id(2), id(3), id(1), id(6), id(7), id(4), id(5)]);
    expect(placed.get(id(8))?.parent_id).toBeNull();
    expect(placed.get(id(7))?.parent_id).toBeNull();
    expect(placed.get(id(5))?.parent_id).toBe(id(1));
    const key = (n: number) => placed.get(id(n))?.position as string;
    expect(key(8) < key(2) && key(2) < key(3) && key(3) < key(1)).toBe(true);
    expect(key(4) < key(5)).toBe(true);
    expect([...placed.values()].every((p) => isValid(p.position))).toBe(true);
    expect([...placed.values()].every((p) => p.trash_root === null)).toBe(true);
  });

  test("a trashed page names its topmost trashed ancestor", () => {
    const pages = [
      live(1, 100, null, 1),
      binned(2, 100, 1, 1),
      binned(3, 100, 2, 1),
      binned(4, 100, 3, 1),
      binned(5, 100, 1, 2),
      live(6, 100, 4, 1),
      binned(7, 200, 4, 1),
    ];
    const [order, placed] = place(pages);
    expect(order.length).toBe(7);
    const root = (n: number) => placed.get(id(n))?.trash_root;
    expect(root(1)).toBeNull();
    expect(root(2)).toBe(id(2));
    expect(root(3)).toBe(id(2));
    expect(root(4)).toBe(id(2));
    expect(root(5)).toBe(id(5));
    expect(root(6)).toBeNull();
    expect(root(7)).toBe(id(7));
  });

  test("a parent cycle is cut at its lowest id", () => {
    const pages = [binned(1, 100, 2, 1), binned(2, 100, 1, 1)];
    const [order, placed] = place(pages);
    expect(order).toEqual([id(1), id(2)]);
    expect(placed.get(id(1))?.parent_id).toBeNull();
    expect(placed.get(id(2))?.parent_id).toBe(id(1));
    expect(placed.get(id(1))?.trash_root).toBe(id(1));
    expect(placed.get(id(2))?.trash_root).toBe(id(1));
  });
});
