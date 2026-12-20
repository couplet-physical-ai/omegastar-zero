// Stand-ins for other threads' modules this checkout lacks; it must load before the sign files.
import "./test-support.ts";

import { describe, expect, test } from "bun:test";

const { hookId, pseudoAddress, random, secretName, tokenHash } = await import("./people.ts");

describe("people", () => {
  test("tokens are stored the way the engine stores them", () => {
    expect(tokenHash("api_abc")).toBe(
      "efd65b4204fa230f521bb06f815c09a7566419acb636265d4d77969c5457af92aa2a68d20deac9e2e0e2c32d6bfa7588e08d5ea2cb393ff2c2049a8e69c8a422",
    );
  });

  test("people get stable names and addresses", () => {
    const person = "0193f6a4-1c2d-7e3f-8a9b-0c1d2e3f4a5b";
    expect(pseudoAddress(person)).toBe("198.18.74.91");
    expect(hookId(person)).toBe("omz_0193f6a41c2d7e3f8a9b0c1d2e3f4a5b");
    expect(secretName(person)).toBe("token.0193f6a4-1c2d-7e3f-8a9b-0c1d2e3f4a5b");
    const one = random(32);
    expect(one.length).toBe(32);
    expect(/^[a-z0-9]+$/.test(one)).toBe(true);
    expect(one).not.toBe(random(32));
  });
});
