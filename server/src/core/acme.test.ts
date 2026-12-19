import { expect, test } from "bun:test";

import { Acme, LETS_ENCRYPT } from "./acme.ts";
import { parseToml } from "./toml.ts";

test("lets encrypt unless the file or environment says otherwise", () => {
  let acme = new Acme();
  expect(acme.directoryUrl()).toBe(LETS_ENCRYPT);
  acme.applyEnv(() => undefined);
  expect(acme).toEqual(new Acme());

  acme = Acme.fromToml('directory = "https://127.0.0.1:14000/dir"\nca_root = "/etc/pebble.pem"\n');
  expect(acme.directoryUrl()).toBe("https://127.0.0.1:14000/dir");
  expect(acme.caRoot).toBe("/etc/pebble.pem");
  acme.applyEnv((name) => {
    switch (name) {
      case "OMZ_ACME_DIRECTORY":
        return "https://ca.example.com/dir";
      case "OMZ_ACME_CA_ROOT":
        return "/root.pem";
      case "OMZ_ACME_CONTACT":
        return "ops@example.com";
      default:
        return undefined;
    }
  });
  const expected = new Acme();
  expected.directory = "https://ca.example.com/dir";
  expected.caRoot = "/root.pem";
  expected.contact = "ops@example.com";
  expect(acme).toEqual(expected);
  expect(() => Acme.fromToml("other = 1")).toThrow();
});

test("fromToml takes a parsed table and checks types", () => {
  expect(Acme.fromToml({ contact: "a@example.com" }).contact).toBe("a@example.com");
  expect(Acme.fromToml(["d", "/c", "e", 1])).toEqual(Object.assign(new Acme(), { directory: "d", caRoot: "/c", contact: "e" }));
  expect(() => Acme.fromToml({ directory: 1 })).toThrow();
  expect(() => Acme.fromToml({ directory: 1n })).toThrow();
  expect(() => Acme.fromToml("directory = 1979-05-27")).toThrow();
  expect(() => Acme.fromToml("x = ")).toThrow();
});

test("parseToml tells floats from integers", () => {
  const value = parseToml(
    [
      'a = 7480.0',
      'b = 7480',
      'c = [1, 2.5, "3.5", { d = 1e3 }]',
      "e = '''4.5'''",
      'f = """x\n"" 5.5 """',
      '3.5 = 1',
      'g = 1979-05-27 07:32:00.5',
      'h = -inf # 6.5',
      '[t."1.5"]',
      'i = 0x1F',
    ].join("\n"),
  ) as Record<string, unknown>;
  // Integers are bigint and floats number, so a rewrite keeps `7480.0` a float.
  expect(value.a).toBe(7480);
  expect(value.b).toBe(7480n);
  const c = value.c as unknown[];
  expect(c[0]).toBe(1n);
  expect(c[1]).toBe(2.5);
  expect(c[2]).toBe("3.5");
  expect((c[3] as Record<string, unknown>).d).toBe(1000);
  expect(value.e).toBe("4.5");
  expect(value.f).toBe('x\n"" 5.5 ');
  expect((value["3"] as Record<string, unknown>)["5"]).toBe(1n);
  expect(value.h).toBe(-Infinity);
  expect((value.t as Record<string, unknown>)["1.5"]).toEqual({ i: 31n });
});
