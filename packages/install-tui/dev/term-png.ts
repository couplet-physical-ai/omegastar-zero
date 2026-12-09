/**
 * Renders terminal output to PNG with xterm.js in headless Chromium: the same glyph drawing a real terminal does.
 * Env: PLAYWRIGHT_CHROMIUM (path to a Chromium binary, else Playwright's own), SHOT_FONT_DIR (a directory holding
 * JetBrainsMono-Regular.ttf and JetBrainsMono-Bold.ttf; else the system monospace font).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { chromium } from "playwright-core";

export interface Shot {
  out: string;
  cols: number;
  rows: number;
  data: string;
  light?: boolean;
}

const here = import.meta.dir;
const xtermJs = readFileSync(join(here, "../node_modules/@xterm/xterm/lib/xterm.js"), "utf8");
const xtermCss = readFileSync(join(here, "../node_modules/@xterm/xterm/css/xterm.css"), "utf8");
const webglJs = readFileSync(join(here, "../node_modules/@xterm/addon-webgl/lib/addon-webgl.js"), "utf8");

function fontFaces(): { css: string; family: string } {
  const dir = process.env.SHOT_FONT_DIR;
  const regular = dir ? join(dir, "JetBrainsMono-Regular.ttf") : "";
  const bold = dir ? join(dir, "JetBrainsMono-Bold.ttf") : "";
  if (!dir || !existsSync(regular) || !existsSync(bold)) return { css: "", family: "DejaVu Sans Mono, monospace" };
  const face = (file: string, weight: number) =>
    `@font-face{font-family:"Shot Mono";font-weight:${weight};src:url(data:font/ttf;base64,${readFileSync(file).toString("base64")}) format("truetype");}`;
  return { css: face(regular, 400) + face(bold, 700), family: '"Shot Mono", monospace' };
}

const DARK = { background: "#0d1014", foreground: "#d6dbe2", cursor: "#0d1014", selectionBackground: "#2a3340" };
const LIGHT = { background: "#f7f8fa", foreground: "#1c2026", cursor: "#f7f8fa", selectionBackground: "#cfd8e3" };

export async function renderPngs(shots: Shot[]): Promise<void> {
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM || undefined;
  const browser = await chromium.launch({
    executablePath,
    args: ["--font-render-hinting=none", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
  });
  try {
    const page = await browser.newPage({ deviceScaleFactor: 1, viewport: { width: 4800, height: 3200 } });
    const fonts = fontFaces();
    for (const shot of shots) {
      const theme = shot.light ? LIGHT : DARK;
      await page.setContent(
        `<!doctype html><html><head><style>${xtermCss}${fonts.css}
        html,body{margin:0;background:${theme.background};}
        #wrap{display:inline-block;padding:44px 52px;background:${theme.background};}
        .xterm-viewport{overflow:hidden !important;}
        </style></head><body><div id="wrap"><div id="term"></div></div></body></html>`,
      );
      await page.addScriptTag({ content: xtermJs });
      await page.addScriptTag({ content: webglJs });
      await page.evaluate(async (family: string) => {
        await document.fonts.load(`16px ${family}`);
        await document.fonts.load(`bold 16px ${family}`);
      }, fonts.family);
      await page.evaluate(
        async ({ cols, rows, data, theme, family }) => {
          const g = globalThis as unknown as {
            Terminal: new (options: object) => { open(el: Element): void; write(data: string, cb: () => void): void; loadAddon(addon: unknown): void };
            WebglAddon?: { WebglAddon: new () => unknown };
          };
          const term = new g.Terminal({
            cols,
            rows,
            fontFamily: family,
            fontSize: 30,
            lineHeight: 1.1,
            letterSpacing: 0,
            customGlyphs: true,
            allowTransparency: false,
            drawBoldTextInBrightColors: false,
            theme,
            cursorStyle: "bar",
            cursorInactiveStyle: "none",
          });
          const el = document.getElementById("term");
          if (!el) throw new Error("no #term");
          term.open(el);
          if (g.WebglAddon) term.loadAddon(new g.WebglAddon.WebglAddon());
          await new Promise<void>((resolve) => term.write(`${data}\x1b[?25l`, resolve));
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        },
        { cols: shot.cols, rows: shot.rows, data: shot.data, theme, family: fonts.family },
      );
      const wrap = await page.$("#wrap");
      if (!wrap) throw new Error("no #wrap");
      await wrap.screenshot({ path: shot.out });
    }
  } finally {
    await browser.close();
  }
}
