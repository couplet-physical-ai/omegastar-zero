import { describe, expect, it, vi } from "vitest";

import { BUNDLE_VERSION, compareVersions, createServerVersion, RELOAD_DELAY_MS, RELOADED_KEY, verdict } from "./serverVersion";

function memory(): Pick<Storage, "getItem" | "setItem"> & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return { values, getItem: (key) => values.get(key) ?? null, setItem: (key, value) => void values.set(key, value) };
}

function tab(options: { desktop?: boolean; dev?: boolean; busy?: () => boolean } = {}) {
  const session = memory();
  const reload = vi.fn();
  const later = vi.fn((run: () => void, ms: number) => {
    expect(ms).toBe(RELOAD_DELAY_MS);
    run();
  });
  const store = createServerVersion({ desktop: () => options.desktop ?? false, dev: options.dev ?? false, session, reload, later, busy: options.busy });
  return { store, session, reload };
}

describe("server version", () => {
  it("orders versions as semantic versioning does", () => {
    expect(compareVersions("0.2.4", "0.2.5")).toBeLessThan(0);
    expect(compareVersions("0.10.0", "0.9.9")).toBeGreaterThan(0);
    expect(compareVersions("v1.2.3", "1.2.3+build")).toBe(0);
    expect(compareVersions("0.2.4-rc.1", "0.2.4")).toBeLessThan(0);
    expect(compareVersions("0.2.4-rc.2", "0.2.4-rc.10")).toBeLessThan(0);
    expect(compareVersions("0.2.4-alpha", "0.2.4-1")).toBeGreaterThan(0);
    expect(compareVersions("latest", "0.2.4")).toBeNull();
  });

  it("knows the version the bundle was built as", () => {
    expect(compareVersions(BUNDLE_VERSION, "0.0.0")).toBeGreaterThan(0);
  });

  it("reloads on a change, and at once for a bundle older than the server", () => {
    expect(verdict("0.2.4", null, "0.2.4")).toEqual({ kind: "same" });
    expect(verdict("0.2.4", "0.2.4", "0.2.5")).toEqual({ kind: "updated", from: "0.2.4", to: "0.2.5" });
    expect(verdict("0.2.4", "0.2.5", "0.2.4")).toEqual({ kind: "updated", from: "0.2.5", to: "0.2.4" });
    expect(verdict("0.2.3", null, "0.2.4")).toEqual({ kind: "stale", bundle: "0.2.3", server: "0.2.4" });
    expect(verdict("0.2.5", null, "0.2.4")).toEqual({ kind: "same" });
    expect(verdict("", null, "0.2.4")).toEqual({ kind: "same" });
  });

  it("a web tab says it is reloading, then reloads to the new bundle", () => {
    const { store, reload } = tab();
    store.heard(BUNDLE_VERSION);
    expect(store.get()).toMatchObject({ server: BUNDLE_VERSION, first: BUNDLE_VERSION, reloading: null });
    store.lost();
    expect(store.get().away).toBe(true);
    store.heard(BUNDLE_VERSION);
    expect(store.get().away).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    store.heard("99.0.0");
    expect(store.get().reloading).toEqual({ kind: "updated", from: BUNDLE_VERSION, to: "99.0.0" });
    expect(reload).toHaveBeenCalledTimes(1);
    store.heard("99.0.1");
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("an old bundle reloads once per server version, never in a loop", () => {
    const first = tab();
    first.store.heard("99.0.0");
    expect(first.reload).toHaveBeenCalledTimes(1);
    expect(first.session.values.get(RELOADED_KEY)).toBe("99.0.0");
    const again = tab();
    again.session.setItem(RELOADED_KEY, "99.0.0");
    again.store.heard("99.0.0");
    expect(again.reload).not.toHaveBeenCalled();
    again.store.heard("");
    expect(again.store.get().server).toBe("99.0.0");
  });

  it("the desktop app and a dev server keep their bundle", () => {
    for (const options of [{ desktop: true }, { dev: true }]) {
      const { store, reload } = tab(options);
      store.heard("0.0.1");
      store.heard("99.0.0");
      expect(reload).not.toHaveBeenCalled();
      expect(store.get().server).toBe("99.0.0");
    }
  });

  it("an open dialog holds the reload until it closes", () => {
    let open = 3;
    const busy = vi.fn(() => open-- > 0);
    const { store, reload } = tab({ busy });
    store.heard("0.3.0");
    store.heard("0.3.1");
    expect(busy).toHaveBeenCalledTimes(4);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(store.get().reloading?.kind).toBe("updated");
  });
});
