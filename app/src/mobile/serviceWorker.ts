// Registers /sw.js, the worker that lets Chrome offer to install the web app and shows a page that says "No
// connection" when the server cannot be reached. It caches nothing (public/sw.js). The desktop and iPhone apps
// (Tauri) load from the app itself and the dev server reloads on its own, so neither registers it.

export interface WorkerHost {
  tauri: boolean;
  dev: boolean;
  secure: boolean;
  container: Pick<ServiceWorkerContainer, "register"> | undefined;
}

/** Whether this page should register the worker. */
export const wantsWorker = (host: WorkerHost): boolean => !host.tauri && !host.dev && host.secure && host.container !== undefined;

/** Registers the worker once the page has loaded; a failure only means no install prompt and no offline page. */
export async function registerServiceWorker(host: WorkerHost): Promise<boolean> {
  if (!wantsWorker(host) || !host.container) return false;
  try {
    await host.container.register("/sw.js", { scope: "/", updateViaCache: "none" });
    return true;
  } catch {
    return false;
  }
}
