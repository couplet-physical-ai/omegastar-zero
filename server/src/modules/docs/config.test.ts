import { describe, expect, test } from "bun:test";

import { Config } from "../../core/index.ts";

import { blobDir, StoreKind } from "./config.ts";

describe("config", () => {
  test("store names round trip and nothing else parses", () => {
    for (const kind of [StoreKind.Pg, StoreKind.Fs] as const) {
      expect(StoreKind.parse(StoreKind.name(kind))).toBe(kind);
      expect(JSON.parse(JSON.stringify(kind))).toBe(StoreKind.name(kind));
    }
    for (const other of ["", "PG", "s3", "fs "]) {
      expect(StoreKind.parse(other), JSON.stringify(other)).toBeNull();
    }
    expect(StoreKind.default()).toBe(StoreKind.Pg);
  });

  test("the fs store lives in the data directory", () => {
    const config = Config.default();
    config.dataDir = "/srv/omz";
    expect(blobDir(config)).toBe("/srv/omz/docs-blobs");
  });
});
