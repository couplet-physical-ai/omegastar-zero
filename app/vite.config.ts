import { readFileSync } from "node:fs";

import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

/** The version the bundle reports to ../src/shell/serverVersion.ts; scripts/release.sh sets it with the server's. */
const version = (JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string }).version;

export default defineConfig({
  plugins: [react()],
  define: { "import.meta.env.OMZ_VERSION": JSON.stringify(version) },
  clearScreen: false,
  server: { port: 5173, strictPort: true, proxy: { "/api": { target: process.env.OMZ_DEV_API ?? "https://127.0.0.1:7443", secure: false, ws: true } } },
  test: { environment: "node", fsModuleCache: true },
});
