// Starts the service from the environment the server sets: PORT, HOST, DATABASE_URL, DATABASE_CA, OMZ_DB_SCHEMA,
// OMZ_URL and OMZ_MODULE_TOKEN (through the SDK client) and OMZ_JWKS_URL (through the SDK middleware).
import { omz } from "@omegastar-zero/service-sdk";

import { type UiFile, createApp } from "./app";
import { memoryStore, pgStore } from "./store";

export async function start(ui: Map<string, UiFile>): Promise<void> {
  const port = Number(process.env.PORT ?? 3000);
  const hostname = process.env.HOST ?? "127.0.0.1";
  const url = process.env.DATABASE_URL;
  const pg = url ? await pgStore(url, process.env.OMZ_DB_SCHEMA ?? "hello", process.env.DATABASE_CA) : null;
  const store = pg ?? memoryStore();
  const app = createApp({
    store,
    person: (id) => omz().people.get(id),
    notify: (notification) => omz().notify.send(notification),
    ui,
    secret: process.env.HELLO_SIGNING_KEY,
  });
  const server = Bun.serve({ port, hostname, fetch: app.fetch });
  console.log(`hello-service on http://${hostname}:${port} with ${url ? "PostgreSQL" : "memory"} storage and ${ui.size} UI files`);
  // In a pod the service is process 1, and process 1 ignores SIGTERM unless it listens for it.
  // Without a listener, K3s waits 30 s on every update, disable and remove.
  // So finish the requests in flight, close the pool and exit.
  const stop = () => {
    void server
      .stop()
      .then(() => pg?.close())
      .finally(() => process.exit(0));
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
