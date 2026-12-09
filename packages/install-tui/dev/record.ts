/**
 * Runs a command in a real pseudo-terminal wired to a headless xterm, which answers terminal queries like a real one.
 * Takes screenshots at given times.
 * Counts the bytes written each second, to show that nothing is redrawn while setup waits.
 *   bun dev/record.ts --size 100x30 --env .fake/fake.env --shots 5:start,60:pulls --keys 70:q --seconds 75
 *                     --out DIR [--png] [--light] [--no-colorterm] [--prefix name] [--raw FILE] -- <command…>
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { SerializeAddon } from "@xterm/addon-serialize";
import { Terminal } from "@xterm/headless";

import { renderPngs, type Shot } from "./term-png";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    size: { type: "string", default: "100x30" },
    env: { type: "string" },
    shots: { type: "string", default: "" },
    keys: { type: "string", default: "" },
    seconds: { type: "string", default: "30" },
    out: { type: "string", default: "frames" },
    prefix: { type: "string", default: "" },
    png: { type: "boolean", default: false },
    light: { type: "boolean", default: false },
    /** Leave out COLORTERM, as ssh and sudo do: the program sees a 256-colour terminal. */
    "no-colorterm": { type: "boolean", default: false },
    raw: { type: "string" },
  },
});

const [cols, rows] = (values.size ?? "100x30").split("x").map(Number) as [number, number];
const out = values.out ?? "frames";
mkdirSync(out, { recursive: true });
const env: Record<string, string> = { ...(process.env as Record<string, string>), TERM: "xterm-256color", COLORTERM: "truecolor" };
if (values["no-colorterm"]) delete env.COLORTERM;
if (values.env) {
  for (const line of readFileSync(values.env, "utf8").split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) env[line.slice(0, eq)] = line.slice(eq + 1);
  }
}
const pairs = (text: string) =>
  text
    .split(",")
    .filter(Boolean)
    .map((part) => {
      const colon = part.indexOf(":");
      return [Number(part.slice(0, colon)), part.slice(colon + 1)] as [number, string];
    });
const shots = pairs(values.shots ?? "");
const keys = pairs(values.keys ?? "");
const seconds = Number(values.seconds);

const term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 0 });
const serializer = new SerializeAddon();
term.loadAddon(serializer);
const bytesPerSecond = new Map<number, number>();
const raw: Uint8Array[] = [];
const started = performance.now();
const since = () => (performance.now() - started) / 1000;

const pty = new Bun.Terminal({
  cols,
  rows,
  name: "xterm-256color",
  data(_terminal, data) {
    const second = Math.floor(since());
    bytesPerSecond.set(second, (bytesPerSecond.get(second) ?? 0) + data.byteLength);
    if (values.raw) raw.push(new Uint8Array(data));
    term.write(data);
  },
});
term.onData((reply) => pty.write(reply));

const child = Bun.spawn(positionals, { terminal: pty, env });
const pngs: Shot[] = [];
const name = (label: string) => `${values.prefix ? `${values.prefix}-` : ""}${label}`;

const screenText = () => {
  const buffer = term.buffer.active;
  const lines: string[] = [];
  for (let y = 0; y < rows; y += 1) lines.push(buffer.getLine(buffer.viewportY + y)?.translateToString(true) ?? "");
  return lines.join("\n");
};

for (const [at, label] of shots) {
  setTimeout(() => {
    term.write("", () => {
      const text = screenText();
      writeFileSync(join(out, `${name(label)}.txt`), `${text}\n`);
      const ansi = serializer.serialize();
      writeFileSync(join(out, `${name(label)}.ans`), ansi);
      if (values.png) pngs.push({ out: join(out, `${name(label)}.png`), cols, rows, data: ansi, light: values.light });
      console.log(`shot ${name(label)} at ${since().toFixed(1)} s`);
    });
  }, at * 1000);
}
for (const [at, key] of keys) setTimeout(() => pty.write(key === "ctrl-c" ? "\x03" : key), at * 1000);

const exited = await Promise.race([child.exited, Bun.sleep(seconds * 1000).then(() => null)]);
if (exited === null) child.kill();
const code = exited ?? (await child.exited);
await Bun.sleep(200);
const after = screenText();
writeFileSync(join(out, `${name("after-exit")}.txt`), `${after}\n`);
const counts = [...bytesPerSecond.entries()].sort((a, b) => a[0] - b[0]);
writeFileSync(join(out, `${name("bytes-per-second")}.tsv`), counts.map(([s, n]) => `${s}\t${n}`).join("\n") + "\n");
if (values.raw) writeFileSync(values.raw, Buffer.concat(raw));
console.log(`exit ${exited === null ? "killed after timeout" : code}`);
pty.close();
if (pngs.length > 0) await renderPngs(pngs);
