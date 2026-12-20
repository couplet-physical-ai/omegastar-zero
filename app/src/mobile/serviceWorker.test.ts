import { describe, expect, it } from "vitest";

import { registerServiceWorker, type WorkerHost, wantsWorker } from "./serviceWorker";

function host(change: Partial<WorkerHost> = {}): WorkerHost & { calls: unknown[][] } {
  const calls: unknown[][] = [];
  const container = { register: async (...args: unknown[]) => void calls.push(args) } as unknown as ServiceWorkerContainer;
  return { tauri: false, dev: false, secure: true, container, calls, ...change };
}

describe("the home-screen app's service worker", () => {
  it("registers /sw.js for the whole app on a built web app over a secure origin", async () => {
    const web = host();
    expect(await registerServiceWorker(web)).toBe(true);
    expect(web.calls).toEqual([["/sw.js", { scope: "/", updateViaCache: "none" }]]);
  });

  it("stays off in the desktop and iPhone apps, on the dev server, on plain HTTP and without support", () => {
    expect(wantsWorker(host({ tauri: true }))).toBe(false);
    expect(wantsWorker(host({ dev: true }))).toBe(false);
    expect(wantsWorker(host({ secure: false }))).toBe(false);
    expect(wantsWorker(host({ container: undefined }))).toBe(false);
  });

  it("treats a failed registration as no worker", async () => {
    const failing = host({ container: { register: () => Promise.reject(new Error("blocked")) } });
    expect(await registerServiceWorker(failing)).toBe(false);
  });
});
