// @vitest-environment jsdom
// A persisted query asks the network at once; the disk copy (slow to open on a first visit) races it.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const disk = vi.hoisted(() => ({ get: vi.fn(() => new Promise<unknown>(() => {})) }));
vi.mock("./kv", async (orig) => ({ ...(await orig<typeof import("./kv")>()), kvGet: disk.get, kvSet: vi.fn(async () => {}) }));
vi.mock("./store", async (orig) => ({ ...(await orig<typeof import("./store")>()), syncOwner: () => true }));

import { useDocsQuery } from "./hooks";

function Probe({ load }: { load: () => Promise<string> }) {
  const q = useDocsQuery<string>("/qa/persisted", load, { persist: true });
  return <p>{q.data ?? "…"}</p>;
}

afterEach(cleanup);

describe("useDocsQuery with persist", () => {
  it("does not wait for the disk copy before asking the network", async () => {
    const load = vi.fn(async () => "from the network");
    render(<Probe load={load} />);
    expect(await screen.findByText("from the network")).toBeTruthy();
    expect(disk.get).toHaveBeenCalled();
    expect(load).toHaveBeenCalledOnce();
  });
});
