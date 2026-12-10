// Builds dist/hello-service: one executable with the plugin UI (ui/dist) inside it.
// HELLO_TARGET picks another platform, such as bun-linux-x64 or bun-linux-arm64.
import { mkdirSync, writeFileSync } from "node:fs";

import { readUi } from "../src/ui";

const ui = readUi("ui/dist");
if (!ui.has("remoteEntry.js")) throw new Error("ui/dist has no remoteEntry.js: run `bun run build:ui` first");
mkdirSync("dist", { recursive: true });
const encoded = Object.fromEntries([...ui].map(([path, file]) => [path, Buffer.from(file.body).toString("base64")]));
writeFileSync("dist/ui-files.ts", `export default ${JSON.stringify(encoded)} as Record<string, string>;\n`);
writeFileSync(
  "dist/entry.ts",
  [
    'import files from "./ui-files.ts";',
    'import { start } from "../src/server.ts";',
    'import { embeddedUi } from "../src/ui.ts";',
    "await start(embeddedUi(files));",
    "",
  ].join("\n"),
);
const target = process.env.HELLO_TARGET;
const args = ["build", "dist/entry.ts", "--compile", "--minify", "--outfile", "dist/hello-service", ...(target ? [`--target=${target}`] : [])];
const built = Bun.spawnSync(["bun", ...args], { stdout: "inherit", stderr: "inherit" });
if (built.exitCode !== 0) process.exit(built.exitCode ?? 1);
console.log(`dist/hello-service with ${ui.size} UI files${target ? ` for ${target}` : ""}`);
