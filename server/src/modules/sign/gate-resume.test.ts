// The Sign gate after a server start: it opens on its port from before and answers from the engine's stored address,
// before the engine's first pass.

// Stand-ins for other threads' modules this checkout lacks; it must load before the sign files.
import "./test-support.ts";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { testState } from "../../core/testing.ts";

const { pointAt, reset, resumeAt, resumeFrom, start } = await import("./gate.ts");

/** A stand-in engine that answers `name`. */
function engine(name: string): ReturnType<typeof Bun.serve> {
  return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(name) });
}

/** A port nothing listens on right now. */
function freePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = probe.port ?? 0;
  probe.stop(true);
  return port;
}

describe("gate after a server start", () => {
  // Other test files of this process may have started the gate and pointed it already.
  beforeAll(reset);
  afterAll(reset);

  test("opens on its port from before, waits for the stored address, and the engine's own pass wins", async () => {
    const before = engine("stored");
    const after = engine("found");
    try {
      const port = freePort();
      const address = await start(testState([]), port);
      expect(address).toBe(`127.0.0.1:${port}`);
      const page = async (): Promise<[number, string]> => {
        const answer = await fetch(`http://${address}/sign/n7nUoxt-rmllWvnqYD6QB`);
        return [answer.status, await answer.text()];
      };
      // No address and none stored: 503, as before.
      expect((await page())[0]).toBe(503);
      resumeFrom(() => Promise.resolve(null));
      expect((await page())[0]).toBe(503);
      expect(resumeAt(null, "https://sign.example.com")).toBe(false);
      // A request while the stored address is read waits for it.
      resumeFrom(async () => {
        await Bun.sleep(300);
        return { addr: `127.0.0.1:${before.port}`, publicUrl: "https://sign.example.com" };
      });
      expect(await page()).toEqual([200, "stored"]);
      // The pass's own address wins, and the stored one never overrides it.
      pointAt(`127.0.0.1:${after.port}`, "https://sign.example.com");
      expect(resumeAt(`127.0.0.1:${before.port}`, "https://sign.example.com")).toBe(false);
      expect(await page()).toEqual([200, "found"]);
    } finally {
      before.stop(true);
      after.stop(true);
    }
  });
});
