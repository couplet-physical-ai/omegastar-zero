import { describe, expect, test } from "bun:test";

import type { Alert } from "./model.ts";
import { installMocks } from "./test-mocks.ts";

await installMocks();
const { notice } = await import("./poller.ts");

describe("poller", () => {
  test("notices say what opened and what cleared", () => {
    const alert: Alert = {
      id: "node_offline:node:omzlab/pve-2",
      severity: "critical",
      kind: "node_offline",
      target: "node:omzlab/pve-2",
      message: "pve-2 is offline",
      since: "2026-12-16T12:00:00Z",
    };
    const host = "00000000-0000-0000-0000-000000000001";
    const opened = notice({ kind: "Opened", host, alert: { ...alert } });
    expect(opened.title).toBe("pve-2 is offline");
    expect(opened.body).toBe("Critical Proxmox alert");
    expect(opened.url).toBe("/proxmox");
    expect((opened.data as Record<string, unknown>).kind).toBe("node_offline");
    const cleared = notice({ kind: "Cleared", host, alert });
    expect(cleared.title).toBe("Cleared: pve-2 is offline");
    expect(cleared.thread).toBe(opened.thread);
  });
});
