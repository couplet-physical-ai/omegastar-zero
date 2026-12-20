import { describe, expect, it } from "vitest";

import { latestText } from "./charts";
import { minutesLeft } from "./Hosts";
import { nodeColumns } from "./Overview";
import { liveWord } from "./parts";
import type { Alert, PveNode } from "./types";

const pct = (value: number) => `${Math.round(value * 100)}%`;

describe("small words on the Proxmox pages", () => {
  it("a fresh 30-minute code reads 30 min, not 31", () => {
    const now = Date.parse("2026-12-20T09:00:00.000Z");
    expect(minutesLeft("2026-12-20T09:30:00.400Z", now)).toBe(30);
    expect(minutesLeft("2026-12-20T09:00:20.000Z", now)).toBe(0);
  });

  it("the stream says Connecting before its first numbers and Reconnecting only after a drop", () => {
    expect(liveWord(false, null)).toBe("Connecting");
    expect(liveWord(true, null)).toBe("Live");
    expect(liveWord(false, 1_766_221_200_000)).toBe("Reconnecting");
  });

  it("a series that ends without a value shows a dash, not an old number", () => {
    expect(latestText([0.41, 0.4, null], pct)).toBe("–");
    expect(latestText([0.41, 0.2], pct)).toBe("20%");
    expect(latestText(undefined, pct)).toBe("–");
  });

  it("node alert counts wait for the guest list instead of showing none", () => {
    const columns = nodeColumns([] as Alert[], { cpu: 0.9, memory: 0.9, storage: 0.9, sustain_s: 300 } as never, new Map(), { waiting: true });
    const alerts = columns.find((column) => column.id === "alerts");
    const cell = alerts?.cell({ id: "omzlab/pve-1", name: "pve-1" } as PveNode) as { props: { children: unknown } };
    expect(cell.props.children).toBe("…");
  });
});
