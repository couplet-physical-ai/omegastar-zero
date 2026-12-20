import { describe, expect, it, vi } from "vitest";

vi.mock("@module-federation/runtime", () => ({
  getInstance: vi.fn(() => ({})),
  init: vi.fn(),
  loadRemote: vi.fn(async () => ({ default: () => null })),
  registerRemotes: vi.fn(),
}));
vi.mock("../mobile/native", () => ({ serverAssetUrl: (path: string) => `omzserver://localhost${path}` }));

import { registerRemotes } from "@module-federation/runtime";

import { loadPluginComponent } from "./federation";
import type { PluginInput } from "./types";

const plugin = {
  id: "procure",
  version: "0.2.4",
  remote: { name: "procure", entry: "/modules/procure/ui/remoteEntry.js?v=0.2.4" },
  exposes: { "./Requests": { kind: "page" } },
} as unknown as PluginInput;

describe("loadPluginComponent", () => {
  it("registers the remote entry through the app's server asset URL", async () => {
    const C = await loadPluginComponent(plugin, "./Requests");
    expect(typeof C).toBe("function");
    expect(vi.mocked(registerRemotes)).toHaveBeenCalledWith(
      [{ name: "procure", entry: "omzserver://localhost/modules/procure/ui/remoteEntry.js?v=0.2.4", type: "module" }],
      { force: false },
    );
  });
});
