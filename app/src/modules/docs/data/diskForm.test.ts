// A page's disk copy leaves out a large body: the live doc's own disk copy holds that page.
// Everything else of the record is kept, and a small page keeps its body.
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { bigDoc } from "../editor/dev/bigDoc";
import { DocsCache } from "./cache";
import { DISK_CONTENT_LIMIT, diskForm, jsonOver, kvClear, kvGet, setKvOwner } from "./kv";

beforeEach(async () => {
  setKvOwner("person-ada");
  await kvClear();
});

/** What the disk holds for `key` (the write before it has gone in: IndexedDB runs them in order). */
const onDisk = (key: string) => kvGet<Record<string, unknown>>(key);

const page = (content: unknown) => ({ id: "p1", title: "Pump spec", content_rev: 7, my_level: "edit", labels: ["ops"], content });

describe("a page's disk copy", () => {
  it("jsonOver reads the size of JSON text up to its limit", () => {
    const doc = bigDoc(300);
    const size = JSON.stringify(doc).length;
    expect(size).toBeGreaterThan(DISK_CONTENT_LIMIT);
    expect(jsonOver(doc, size - 2048)).toBe(true);
    expect(jsonOver(doc, size + 2048)).toBe(false);
    expect(jsonOver({ type: "doc", content: [{ type: "paragraph" }] }, 64)).toBe(false);
  });

  it("a page over 256 KB of content goes to disk without its content, everything else kept", async () => {
    const c = new DocsCache();
    const big = page(bigDoc(300));
    await c.fetch("/pages/p1", async () => big, { persist: true });
    const { content: _, ...rest } = big;
    expect(await onDisk("/pages/p1")).toEqual(rest);
    expect(await onDisk("/pages/p1")).not.toHaveProperty("content");
    // Memory keeps the whole page.
    expect(c.peek<typeof big>("/pages/p1")!.content).toBe(big.content);
    // A write's answer (cache.set) is stored without its content too.
    c.set("/pages/p1", { ...big, title: "Pump spec v2" });
    expect(await onDisk("/pages/p1")).toEqual({ ...rest, title: "Pump spec v2" });
  });

  it("a smaller page keeps its content on disk", async () => {
    const c = new DocsCache();
    const small = page(bigDoc(16));
    await c.fetch("/pages/p1", async () => small, { persist: true });
    expect(await onDisk("/pages/p1")).toEqual(small);
    expect(diskForm({ items: [] })).toEqual({ items: [] });
  });
});
