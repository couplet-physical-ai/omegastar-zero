import { describe, expect, test } from "bun:test";
import {
  ADMIN,
  COMMENT,
  EDIT,
  NONE,
  Override,
  VIEW,
  Via,
  allows,
  carriesPrincipals,
  effective,
  governing,
  isLevel,
  maxLevel,
} from "./access.ts";

const VIAS = [Via.Anonymous, Via.Setup, Via.Person, Via.ApiKey] as const;
const OVERRIDES = [Override.None, Override.SpaceAdmin, Override.SuperAdmin] as const;

describe("docmodel access", () => {
  test("the_levels_are_a_chain_from_view_to_admin", () => {
    expect([NONE, VIEW, COMMENT, EDIT, ADMIN]).toEqual([0, 1, 2, 3, 4]);
    for (let level = 0; level <= 0xff; level++) {
      expect(isLevel(level), String(level)).toBe(level >= 1 && level <= 4);
    }
  });

  test("only_people_and_their_keys_carry_principals", () => {
    for (const via of VIAS) {
      const expected = via === Via.Person || via === Via.ApiKey;
      expect(carriesPrincipals(via), via).toBe(expected);
    }
  });

  test("the_acl_level_is_the_highest_matching_grant", () => {
    expect(maxLevel([])).toBe(NONE);
    const lists: number[][] = [[]];
    for (let a = 0; a <= 5; a++) {
      lists.push([a]);
      for (let b = 0; b <= 5; b++) {
        lists.push([a, b]);
        for (let c = 0; c <= 5; c++) lists.push([a, b, c]);
      }
    }
    for (const levels of lists) {
      const max = maxLevel(levels);
      expect(levels.every((level) => level <= max), `${levels} -> ${max}`).toBe(true);
      expect(levels.length === 0 || levels.includes(max), `${levels} -> ${max}`).toBe(true);
    }
    expect(maxLevel([0xff, 0])).toBe(0xff);
  });

  test("the_nearest_restriction_governs", () => {
    for (let len = 0; len <= 10; len++) {
      for (let bits = 0; bits < 1 << len; bits++) {
        const owns = Array.from({ length: len }, (_, i) => (bits & (1 << i)) !== 0);
        const index = governing(owns);
        if (index !== undefined) {
          expect(owns[index]).toBe(true);
          expect(owns.slice(0, index).every((own) => !own), `${owns} -> ${index}`).toBe(true);
        } else {
          expect(owns.every((own) => !own), String(owns)).toBe(true);
        }
      }
    }
  });

  test("overrides_only_raise_to_admin", () => {
    for (let acl = 0; acl <= 0xff; acl++) {
      for (const by of OVERRIDES) {
        const result = effective(acl, by);
        expect(result <= ADMIN, `${acl} ${by}`).toBe(true);
        if (acl <= ADMIN) expect(result >= acl, `${acl} ${by}`).toBe(true);
        if (by === Override.None) {
          expect(result, String(acl)).toBe(Math.min(acl, ADMIN));
        } else {
          expect(result, `${acl} ${by}`).toBe(ADMIN);
        }
      }
    }
  });

  test("a_level_allows_every_lesser_level_and_none_allows_nothing", () => {
    for (let level = 0; level <= 0xff; level++) {
      for (let needed = 0; needed <= 0xff; needed++) {
        const ok = allows(level, needed);
        expect(ok, `${level} ${needed}`).toBe(needed >= 1 && needed <= 4 && level >= needed);
        if (ok) {
          for (let lesser = VIEW; lesser <= needed; lesser++) {
            expect(allows(level, lesser), `${level} ${needed} ${lesser}`).toBe(true);
          }
        }
      }
      expect(allows(level, NONE), String(level)).toBe(false);
      expect(allows(NONE, level), String(level)).toBe(false);
    }
  });

  test("the_named_levels_allow_what_their_names_say", () => {
    expect(allows(VIEW, VIEW) && !allows(VIEW, COMMENT)).toBe(true);
    expect(allows(COMMENT, VIEW) && allows(COMMENT, COMMENT) && !allows(COMMENT, EDIT)).toBe(true);
    expect(allows(EDIT, COMMENT) && allows(EDIT, EDIT) && !allows(EDIT, ADMIN)).toBe(true);
    expect(allows(ADMIN, EDIT) && allows(ADMIN, ADMIN)).toBe(true);
    expect(allows(effective(NONE, Override.SpaceAdmin), ADMIN)).toBe(true);
    expect(allows(effective(NONE, Override.None), VIEW)).toBe(false);
  });
});
