/**
 * Draws the screen for moments of the replayed install without a terminal: fast design iteration.
 *   bun dev/frames.ts [--size 140x45,100x30,80x24] [--kind success|failure] [--at 20,90] [--light] [--256] [--png DIR] [--text]
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { GridCanvas } from "../src/canvas";
import { Tracker } from "../src/model";
import { Tweens } from "../src/motion";
import { decodePairing } from "../src/pairing";
import { snap256 } from "../src/palette";
import { DARK, for256, LIGHT, type Rgb } from "../src/theme";
import { draw } from "../src/view";
import { DEMO_CODE, DEMO_FACTS } from "./demo";
import { end, type Kind, stateAt } from "./scenario";
import { renderPngs, type Shot } from "./term-png";

const { values } = parseArgs({
  options: {
    size: { type: "string", default: "140x45,100x30,80x24" },
    kind: { type: "string", default: "success" },
    at: { type: "string", default: "8,40,96,118,150,end" },
    light: { type: "boolean", default: false },
    "256": { type: "boolean", default: false },
    png: { type: "string" },
    text: { type: "boolean", default: false },
  },
});

const kind = values.kind as Kind;
const sizes = (values.size ?? "").split(",").map((size) => size.split("x").map(Number) as [number, number]);
const times = (values.at ?? "").split(",").map((at) => (at === "end" ? end(kind) + 1 : Number(at)));
const theme = values["256"] ? for256(values.light ? LIGHT : DARK) : values.light ? LIGHT : DARK;
const shots: Shot[] = [];
const T0 = 1_765_310_400;

for (const at of times) {
  const tracker = new Tracker();
  tracker.setLink("live", "", T0);
  for (let t = 0; t <= at; t += 0.25) tracker.ingest(stateAt(t, kind, DEMO_CODE), T0 + t);
  const tweens = new Tweens();
  for (const [cols, rows] of sizes) {
    const canvas = new GridCanvas(cols, rows);
    // What the terminal renderer does on a 256-colour terminal: every colour snapped to the curated palette.
    const target = values["256"]
      ? { width: cols, height: rows, put: (x: number, y: number, ch: string, fg: Rgb, bg: Rgb | null = null, attrs = 0) => canvas.put(x, y, ch, snap256(fg), bg && snap256(bg), attrs) }
      : canvas;
    draw(target, {
      tracker,
      facts: DEMO_FACTS,
      pairing: decodePairing(DEMO_CODE),
      code: DEMO_CODE,
      theme,
      tweens,
      ui: { copiedAt: null, codeAt: null },
      now: T0 + at,
      server: "https://127.0.0.1:7443",
    });
    const name = `${kind}-${cols}x${rows}-t${String(Math.round(at)).padStart(3, "0")}${values.light ? "-light" : ""}${values["256"] ? "-256" : ""}`;
    if (values.text) console.log(`=== ${name}\n${canvas.toText()}\n`);
    else if (!values.png) console.log(`=== ${name}\n${canvas.toAnsi()}\n`);
    if (values.png) {
      mkdirSync(values.png, { recursive: true });
      writeFileSync(join(values.png, `${name}.txt`), `${canvas.toText()}\n`);
      shots.push({ out: join(values.png, `${name}.png`), cols, rows, data: canvas.toAnsi().replaceAll("\n", "\r\n"), light: values.light });
    }
  }
}
if (shots.length > 0) await renderPngs(shots);
