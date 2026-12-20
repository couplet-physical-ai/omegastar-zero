import { expect, test } from "bun:test";

import { UpdateError } from "./errors.ts";

test("the chain names every cause", () => {
  const error = UpdateError.io("/srv/x")(new Error("disk full"));
  expect(error.chain()).toBe("/srv/x: disk full");
  const plain = new UpdateError({ kind: "NoSum", name: "omzero-x.tar.gz" });
  expect(plain.chain()).toBe("SHA256SUMS has no line for omzero-x.tar.gz");
});
