// Builds the plugin as a Module Federation remote: dist/remoteEntry.js, its chunks, and omegastar-plugin.json.
// React, React DOM and the SDK come from the app at runtime (shared singletons with `import: false`),
// so the bundle never carries its own copy.
import { readFileSync } from "node:fs";

import { federation } from "@module-federation/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const MANIFEST = "omegastar-plugin.json";
const manifest = JSON.parse(readFileSync(MANIFEST, "utf8")) as {
  remote: { name: string; entry: string };
  exposes: Record<string, { kind: string }>;
};

/** Expose `./Page` is built from `src/Page.tsx`, and so on. */
const exposes = Object.fromEntries(Object.keys(manifest.exposes).map((key) => [key, `./src/${key.replace(/^\.\//, "")}.tsx`]));

const host = (requiredVersion: string) => ({ singleton: true, import: false as const, requiredVersion });

function copyManifest(): Plugin {
  return {
    name: "copy-plugin-manifest",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: MANIFEST, source: readFileSync(MANIFEST, "utf8") });
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [
    react(),
    federation({
      name: manifest.remote.name,
      filename: manifest.remote.entry,
      exposes,
      shared: {
        react: host("^19.0.0"),
        "react/jsx-runtime": host("^19.0.0"),
        "react-dom": host("^19.0.0"),
        "@omegastar-zero/sdk": host("^1.0.0"),
      },
      dts: false,
    }),
    copyManifest(),
  ],
  // No index.html: the remote entry that federation emits is the only entry.
  build: { target: "es2022", outDir: "dist", emptyOutDir: true, rollupOptions: { input: {} } },
});
