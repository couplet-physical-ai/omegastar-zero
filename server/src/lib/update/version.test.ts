import { expect, test } from "bun:test";

import { Version } from "./version.ts";

function v(text: string): Version {
  return Version.parse(text);
}

test("versions parse with or without the v and drop build metadata", () => {
  const parsed = v("v0.2.4");
  expect([parsed.major, parsed.minor, parsed.patch, parsed.pre]).toEqual([0, 2, 4, []]);
  expect(parsed.equals(v("0.2.4"))).toBe(true);
  expect(v("1.10.0-rc.1+abc").pre).toEqual(["rc", "1"]);
  expect(v(" 2.0.0 ").toString()).toBe("2.0.0");
  expect(v("0.2.4-test").toString()).toBe("0.2.4-test");
  expect(v("0.2.4").isRelease()).toBe(true);
  expect(v("0.2.4-test").isRelease()).toBe(false);
  for (const bad of ["", "1", "1.2", "1.2.3.4", "1.x.3", "1.2.3-", "1.2.3-a..b", "-1.2.3", "1.2.+3"]) {
    expect(() => Version.parse(bad)).toThrow();
  }
});

test("versions order as semver does", () => {
  const ordered = [
    "0.2.3",
    "0.2.4-alpha",
    "0.2.4-alpha.1",
    "0.2.4-alpha.beta",
    "0.2.4-beta.2",
    "0.2.4-beta.11",
    "0.2.4-rc.1",
    "0.2.4",
    "0.2.10",
    "0.10.0",
    "1.0.0",
  ];
  for (let i = 0; i + 1 < ordered.length; i++) {
    const a = ordered[i] as string;
    const b = ordered[i + 1] as string;
    expect(v(a).lt(v(b))).toBe(true);
    expect(v(b).gt(v(a))).toBe(true);
  }
  expect(v("1.2.3").equals(v("v1.2.3+build"))).toBe(true);
  expect(v("1.2.3").cmp(v("1.2.3"))).toBe(0);
});
