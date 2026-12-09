import { describe, expect, it } from "vitest";

import { BlobUrlCache } from "./blobs";

describe("BlobUrlCache", () => {
  it("evicts and revokes the least recently used URL", () => {
    const revoked: string[] = [];
    const cache = new BlobUrlCache(2, (url) => revoked.push(url));
    cache.set("/a", "blob:a");
    cache.set("/b", "blob:b");
    expect(cache.get("/a")).toBe("blob:a");
    cache.set("/c", "blob:c");
    expect(revoked).toEqual(["blob:b"]);
    expect(cache.get("/b")).toBeUndefined();
    expect(cache.get("/a")).toBe("blob:a");
    expect(cache.get("/c")).toBe("blob:c");
  });

  it("revokes a replaced URL for the same path", () => {
    const revoked: string[] = [];
    const cache = new BlobUrlCache(4, (url) => revoked.push(url));
    cache.set("/a", "blob:1");
    cache.set("/a", "blob:2");
    expect(revoked).toEqual(["blob:1"]);
    expect(cache.get("/a")).toBe("blob:2");
  });
});
