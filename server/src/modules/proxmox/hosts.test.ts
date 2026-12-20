import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { fromValue, parseJson } from "../../core/index.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { NodeCert } from "./model.ts";
import { installMocks } from "./test-mocks.ts";

await installMocks();
const { endpoints } = await import("./hosts.ts");
const { MemberSchema } = await import("./pve.ts");

describe("hosts", () => {
  test("other nodes become pinned fallbacks", () => {
    const doc = parseJson(readFileSync(join(import.meta.dir, "fixtures", "cluster_status.json"), "utf8")) as {
      data: unknown;
    };
    const members = fromValue(z.array(MemberSchema), doc.data);
    const nodes = members.filter((m) => m.type === "node");
    const primary = new URL("https://10.0.0.11:8006/");
    const certs: NodeCert[] = [
      {
        name: "pve-2",
        fingerprint:
          "0A:DE:7C:6F:27:D3:EB:D7:DA:57:62:C2:65:80:23:F1:F9:B5:65:4B:F8:C8:43:29:57:F9:01:8D:4F:0E:D8:17",
      },
    ];
    const pin = "pinned";
    const found = endpoints(nodes, certs, primary, pin);
    expect(found.length).toBe(1);
    expect(found[0]?.node).toBe("pve-2");
    expect(found[0]?.url).toBe("https://10.0.0.12:8006/");
    expect(found[0]?.fingerprint).toBe("0ade7c6f27d3ebd7da5762c2658023f1f9b5654bf8c8432957f9018d4f0ed817");
    expect(endpoints(nodes, [], primary, pin)).toEqual([]);
    const trusted = endpoints(nodes, [], primary, null);
    expect(trusted.length).toBe(1);
    expect(trusted[0]?.fingerprint).toBeNull();
  });
});
