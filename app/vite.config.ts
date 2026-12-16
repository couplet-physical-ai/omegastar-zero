import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: { port: 5173, strictPort: true, proxy: { "/api": { target: process.env.OMZ_DEV_API ?? "https://127.0.0.1:7443", secure: false, ws: true } } },
  test: { environment: "node" },
});
