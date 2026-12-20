// Dev-only bundle check: builds each editor entry alone and reports gzip size and forbidden modules.
// Run from app/: timeout 600 node src/modules/docs/editor/dev/size.mjs [--why] (--why: top modules per eager graph)
// `gate()` checks the all-in budgets only. The block-type checklist (docs/build/docs-block-type.md) runs this file.
import { build } from "vite";
import { gzipSync } from "node:zlib";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
export const ENTRIES = {
  // 26 KB, up from Folio's 25: this repo's newer Vite, and the static reader carries its own tokens (host/tokens.css).
  static: { file: here("../static.ts"), budget: 26 * 1024, target: 22 * 1024, forbid: /@tiptap|prosemirror|[\\/]yjs[\\/]|^yjs$|y-protocols|lib0|katex|mermaid|lowlight|highlight\.js/ },
  entry: { file: here("../index.ts"), budget: 60 * 1024, target: 50 * 1024, forbid: /@tiptap|prosemirror|[\\/]yjs[\\/]|^yjs$|y-protocols|lib0|katex|mermaid|lowlight|highlight\.js/ },
  editor: { file: here("../impl/DocEditorImpl.tsx"), budget: 300 * 1024, target: 250 * 1024, forbid: /mermaid|katex|highlight\.js|cytoscape|lowlight/ },
  // Third light path, imported by view-level readers beside their provider: its own code only (Yjs is theirs).
  hl: { file: here("../highlights.ts"), budget: 2 * 1024, target: 2 * 1024, forbid: /@tiptap|prosemirror|katex|mermaid|lowlight|highlight\.js|lucide/, own: /^(yjs|lib0|y-protocols)(\/|$)/, noLazy: true },
  un: { file: here("../unsent.ts"), budget: 2 * 1024, target: 2 * 1024, forbid: /@tiptap|prosemirror|katex|mermaid|lowlight|highlight\.js|lucide/, own: /^(yjs|lib0|y-protocols)(\/|$)/, noLazy: true },
};

const REACT = /^(react|react-dom)(\/|$)/;
/** Information only, never a gate: lucide's icon runtime is on the host (the app uses it everywhere); Yjs is shared
 * with docs-app's provider chunk, so the app build counts it once (it still arrives with Docs, for readers too). */
const HOST = /^(yjs|lib0|y-protocols)(\/|$)|[\\/]?createLucideIcon\.mjs$/;

/** "all-in" (the gate: contract budgets) counts everything but React; "on the host" also leaves out HOST, printed
 * for information against the headroom targets and never failing the run. */
async function measure(name, e, onHost, log = console.log) {
  const { file, forbid } = e;
  const budget = e.budget;
  const out = await build({
    configFile: false,
    logLevel: "silent",
    plugins: [react()],
    build: {
      write: false,
      target: "es2022",
      minify: true,
      cssCodeSplit: true,
      assetsInlineLimit: 0,
      rollupOptions: { input: { [name]: file }, preserveEntrySignatures: "strict", external: (id) => REACT.test(id) || (onHost && HOST.test(id)) || !!e.own?.test(id) },
    },
  });
  const outputs = (Array.isArray(out) ? out : [out]).flatMap((o) => o.output);
  let eager = 0;
  let lazy = 0;
  const bad = [];
  const why = new Map();
  for (const o of outputs) {
    const code = o.type === "chunk" ? o.code : o.source;
    const gz = gzipSync(Buffer.from(code)).length;
    const isEntry = o.type === "chunk" ? isStaticImport(outputs, o.fileName) : o.fileName.endsWith(".css") && eagerCss(outputs).has(o.fileName);
    if (!o.fileName.endsWith(".js") && !o.fileName.endsWith(".css")) continue;
    if (isEntry) eager += gz;
    else lazy += gz;
    if (o.type === "chunk" && isEntry) for (const m of [...Object.keys(o.modules), ...o.imports]) if (forbid.test(m)) bad.push(m.replace(/.*node_modules[\\/]/, ""));
    if (isEntry) tally(why, o, gz);
  }
  if (e.noLazy && lazy > 0) bad.push("a lazy chunk (this entry must stay one small module graph)");
  const ok = (onHost || eager <= budget) && !bad.length;
  const what = onHost ? "on the host" : e.own ? "own code   " : "all-in     ";
  const tag = onHost ? "info" : ok ? "ok  " : "FAIL";
  log(`${tag} ${name.padEnd(6)} ${what}: eager ${(eager / 1024).toFixed(2)} KB gz (${onHost ? "information only" : `budget ${budget / 1024} KB, headroom target ${e.target / 1024} KB`}), lazy ${(lazy / 1024).toFixed(1)} KB gz`);
  for (const b of [...new Set(bad)].slice(0, 20)) log(`     forbidden in eager graph: ${b}`);
  if (WHY) for (const [k, v] of [...why].toSorted((a, b) => b[1] - a[1]).slice(0, Number(process.env.WHY_N ?? 30))) log(`     ${(v / 1024).toFixed(1).padStart(6)} KB  ${k}`);
  return ok;
}

const WHY = process.argv.includes("--why");

/** Approximate gzip KB per package or source file: the chunk's gzip size split by rendered length. */
function tally(why, o, gz) {
  if (o.type !== "chunk") return void why.set(`css ${o.fileName}`, gz);
  const mods = Object.entries(o.modules);
  const total = mods.reduce((a, [, m]) => a + m.renderedLength, 0) || 1;
  for (const [id, m] of mods) {
    const nm = id.split(/node_modules[\\/]/).pop();
    const key = id.includes("node_modules") ? nm.split(/[\\/]/).slice(0, nm.startsWith("@") ? 2 : 1).join("/") : id.replace(/.*src[\\/]docs[\\/]/, "");
    why.set(key, (why.get(key) ?? 0) + (gz * m.renderedLength) / total);
  }
}

/** CSS files imported by eagerly reachable chunks. */
function eagerCss(outputs) {
  const css = new Set();
  for (const o of outputs) if (o.type === "chunk" && isStaticImport(outputs, o.fileName)) for (const c of o.viteMetadata?.importedCss ?? []) css.add(c);
  return css;
}

/** True when `file` is reachable from an entry chunk through static imports only. */
function isStaticImport(outputs, file) {
  const chunks = outputs.filter((o) => o.type === "chunk");
  const seen = new Set();
  const stack = chunks.filter((c) => c.isEntry).map((c) => c.fileName);
  while (stack.length) {
    const f = stack.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    const c = chunks.find((x) => x.fileName === f);
    for (const i of c?.imports ?? []) stack.push(i);
  }
  return seen.has(file);
}

/** The gate alone: every entry's all-in graph within its budget and free of forbidden modules. */
export async function gate(log = console.log) {
  let all = true;
  for (const [name, e] of Object.entries(ENTRIES)) all = (await measure(name, e, false, log)) && all;
  return all;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let all = true;
  for (const [name, e] of Object.entries(ENTRIES)) for (const onHost of e.own ? [false] : [false, true]) all = (await measure(name, e, onHost)) && all;
  process.exit(all ? 0 : 1);
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
