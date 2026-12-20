import { describe, expect, test } from "bun:test";

import { OmzError, setBlockingInline, shutdownBlocking } from "../../core/index.ts";
import { fromMarkdown } from "../../lib/docmodel/index.ts";

import { docWire } from "./blocking.ts";
import { Gates, INLINE_BYTES, LARGE_INPUT, convert, inputBytes } from "./convert.ts";

describe("convert", () => {
  test("inputs past a mebibyte take a large slot", async () => {
    const gates = new Gates(1, 1, 50);
    expect(LARGE_INPUT).toBe(1_048_576);
    const small = await gates.slot(LARGE_INPUT);
    expect([gates.large.availablePermits(), gates.small.availablePermits()]).toEqual([1, 0]);
    const large = await gates.slot(LARGE_INPUT + 1);
    expect(gates.large.availablePermits()).toBe(0);
    let busy = false;
    try {
      await gates.slot(LARGE_INPUT + 1);
    } catch {
      busy = true;
    }
    expect(busy).toBe(true); // no slot is busy
    small.release();
    large.release();
    const tiny = await gates.slot(1);
    expect([gates.large.availablePermits(), gates.small.availablePermits()]).toEqual([1, 0]);
    tiny.release();
    expect(await gates.run(3, () => 7)).toBe(7);
  });

  test("input size is string length or serialized json length", () => {
    expect(inputBytes("héllo")).toBe(6);
    expect(inputBytes({ a: [1, 2] })).toBe('{"a":[1,2]}'.length);
  });

  test("small inputs convert on the event loop, larger ones in the pool, errors as off_runtime maps them", async () => {
    setBlockingInline(false);
    try {
      const current = docWire(fromMarkdown("first"));
      const small = await convert("putTarget", 10, { format: "markdown", content: "second", current });
      expect(small.changed).toBeGreaterThan(0);
      const pooled = await convert("putTarget", INLINE_BYTES + 1, { format: "markdown", content: "second", current });
      expect(pooled.changed).toBe(small.changed);
      let refused: unknown;
      try {
        await convert("putTarget", INLINE_BYTES + 1, { format: "json", content: '{"type":"x"}', current });
      } catch (e) {
        refused = e;
      }
      expect(refused instanceof OmzError && refused.code).toBe("docs_invalid_content");
      let broken: unknown;
      try {
        await convert("putTarget", INLINE_BYTES + 1, { format: "json", content: "{", current });
      } catch (e) {
        broken = e;
      }
      expect(broken instanceof OmzError && [broken.code, broken.message.startsWith("room: blocking job failed")]).toEqual([
        "docs_internal",
        true,
      ]);
    } finally {
      setBlockingInline(undefined);
      await shutdownBlocking();
    }
  });
});
