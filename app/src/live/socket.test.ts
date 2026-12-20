// The relay's frames as base64 (the desktop and phone apps): what goes in comes out, byte for byte.
import { describe, expect, it } from "vitest";

import { fromB64, toB64 } from "./socket";

/** The same bytes on every run. */
function bytes(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  let state = seed;
  for (let i = 0; i < length; i += 1) {
    state = (state * 1103515245 + 12345) % 2147483648;
    out[i] = state >>> 16;
  }
  return out;
}

/** What the relay's frames decoded to before: Uint8Array.from with a map function. */
const before = (b: string) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0));

describe("relay frames as base64", () => {
  it("decodes what it encoded, for every padding and for an odd length past one encoding chunk", () => {
    for (const length of [0, 1, 2, 3, 4, 5, 255, 256, 0x8000 + 1, 100_003]) {
      const sent = bytes(length, length + 7);
      const text = toB64(sent);
      expect(fromB64(text)).toEqual(sent);
      expect(fromB64(text)).toEqual(before(text));
    }
  });

  it("reads padded and unpadded text, and every byte value", () => {
    expect([...fromB64("AA==")]).toEqual([0]);
    expect([...fromB64("AAE=")]).toEqual([0, 1]);
    expect([...fromB64("AAEC")]).toEqual([0, 1, 2]);
    expect([...fromB64("/w==")]).toEqual([255]);
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    expect(fromB64(toB64(all))).toEqual(all);
  });
});
