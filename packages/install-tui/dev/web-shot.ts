/**
 * Screenshots the web app's /install page at given moments.
 *   bun dev/web-shot.ts --url "https://127.0.0.1:17443/install#t=…" --shots 20:pulls,90:waiting --out DIR [--dark]
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { chromium } from "playwright-core";

const { values } = parseArgs({
  options: {
    url: { type: "string" },
    shots: { type: "string", default: "5:install" },
    out: { type: "string", default: "web-shots" },
    dark: { type: "boolean", default: false },
    prefix: { type: "string", default: "web" },
  },
});
if (!values.url) throw new Error("--url is required");
const out = values.out ?? "web-shots";
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM || undefined });
try {
  const page = await browser.newPage({
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 860 },
    deviceScaleFactor: 2,
    colorScheme: values.dark ? "dark" : "light",
  });
  const started = Date.now();
  await page.goto(values.url, { waitUntil: "domcontentloaded" });
  for (const part of (values.shots ?? "").split(",").filter(Boolean)) {
    const [at = "0", label = "shot"] = part.split(":");
    const wait = Number(at) * 1000 - (Date.now() - started);
    if (wait > 0) await page.waitForTimeout(wait);
    const file = join(out, `${values.prefix}-${label}${values.dark ? "-dark" : ""}.png`);
    await page.screenshot({ path: file, fullPage: true });
    console.log(`${file} at ${((Date.now() - started) / 1000).toFixed(1)} s`);
  }
} finally {
  await browser.close();
}
