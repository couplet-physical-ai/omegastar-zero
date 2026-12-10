// Starts the service from the environment the server sets: PORT, HOST, DATABASE_URL, OMZ_DB_SCHEMA,
// OMZ_URL and OMZ_MODULE_TOKEN (through the SDK client) and OMZ_JWKS_URL (through the SDK middleware).
import { omz } from "@omegastar-zero/service-sdk";

import { type UiFile, createApp } from "./app";
import { memoryStore, pgStore } from "./store";

export async function start(ui: Map<string, UiFile>): Promise<void> {
  const port = Number(process.env.PORT ?? 3000);
  const hostname = process.env.HOST ?? "127.0.0.1";
  const url = process.env.DATABASE_URL;
  const store = url ? await pgStore(url, process.env.OMZ_DB_SCHEMA ?? "hello") : memoryStore();
  const app = createApp({
    store,
    person: (id) => omz().people.get(id),
    notify: (notification) => omz().notify.send(notification),
    ui,
    secret: process.env.HELLO_SIGNING_KEY,
  });
  Bun.serve({ port, hostname, fetch: app.fetch });
  console.log(`hello-service on http://${hostname}:${port} with ${url ? "PostgreSQL" : "memory"} storage and ${ui.size} UI files`);
}
