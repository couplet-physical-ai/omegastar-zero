/**
 * omzero-tui: the screen `omzero install` shows while the server sets itself up.
 *
 * Env: OMZ_TUI_URL (default https://127.0.0.1:7443), OMZ_TUI_FINGERPRINT (SHA-256 of the server certificate, required),
 * OMZ_TUI_SETUP_TOKEN (shows the pairing code), OMZ_TUI_THEME (dark|light, else asks the terminal).
 * Exit codes: 0 when the person quits or setup is done; anything else tells omzero to fall back to plain output.
 */
import { createCliRenderer, type KeyEvent } from "@opentui/core";

import pkg from "../package.json";
import { follow, normalize, type Server } from "./client";
import { type Facts, localFacts, podmanVersion } from "./facts";
import { isRunning, overall, Tracker } from "./model";
import { Tweens } from "./motion";
import { decodePairing, type Pairing } from "./pairing";
import { summary } from "./summary";
import { Screen } from "./terminal";
import { DARK, for256, LIGHT, type Theme } from "./theme";
import { COPIED_SECONDS, draw, REVEAL_SECONDS, type Ui } from "./view";
import { SPINNER_FPS } from "./widgets";

const HELP = `omzero-tui ${pkg.version}: setup progress for omzero install.
Reads OMZ_TUI_URL, OMZ_TUI_FINGERPRINT and OMZ_TUI_SETUP_TOKEN. Keys: q quits (setup keeps running), c copies the code.`;

const now = () => Date.now() / 1000;

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.includes("--version")) {
    console.log(pkg.version);
    return 0;
  }
  if (args.includes("--help") || args.includes("-h")) {
    console.log(HELP);
    return 0;
  }
  const fingerprint = normalize(process.env.OMZ_TUI_FINGERPRINT ?? "");
  if (fingerprint.length !== 64) {
    console.error("omzero-tui: OMZ_TUI_FINGERPRINT must be the server certificate's SHA-256 (64 hex digits)");
    return 2;
  }
  if (!process.stdout.isTTY || !process.stdin.isTTY) {
    console.error("omzero-tui: needs a terminal");
    return 3;
  }
  const server: Server = {
    base: (process.env.OMZ_TUI_URL || "https://127.0.0.1:7443").replace(/\/+$/, ""),
    fingerprint,
    token: process.env.OMZ_TUI_SETUP_TOKEN || null,
  };

  const renderer = await createCliRenderer({
    screenMode: "alternate-screen",
    useMouse: false,
    exitOnCtrlC: false,
    exitSignals: [],
    targetFps: 30,
    maxFps: 30,
    consoleMode: "disabled",
    useKittyKeyboard: null,
  });

  const forced = process.env.OMZ_TUI_THEME;
  const mode = forced === "light" || forced === "dark" ? forced : await renderer.waitForThemeMode(300).catch(() => null);
  const base: Theme = mode === "light" ? LIGHT : DARK;
  // The theme query above also waits for the replies OpenTUI reads truecolor support from.
  const truecolor = () => process.env.OMZ_TUI_COLORS !== "256" && (renderer.capabilities?.rgb ?? false);
  let theme: Theme = truecolor() ? base : for256(base);
  const tracker = new Tracker();
  const tweens = new Tweens();
  const ui: Ui = { copiedAt: null, codeAt: null };
  let facts: Facts = localFacts();
  let code: string | null = null;
  let pairing: Pairing | null = null;
  let firstState = true;

  const view = () => ({ tracker, facts, pairing, code, theme, tweens, ui, now: now(), server: server.base });
  const screen = new Screen(renderer, (canvas) => draw(canvas, view()), !truecolor());
  renderer.root.add(screen);

  let timer: ReturnType<typeof setTimeout> | null = null;
  let last = now();

  /** Seconds until the next frame, or null when nothing on screen moves. */
  const nextFrame = (t: number): number | null => {
    if (tweens.moving()) return 1 / 30;
    if (ui.codeAt !== null && t - ui.codeAt < REVEAL_SECONDS) return 1 / 30;
    const state = tracker.state;
    if (state && !state.done && tracker.link === "live" && isRunning(state)) return 1 / SPINNER_FPS;
    if (ui.copiedAt !== null && t - ui.copiedAt < COPIED_SECONDS) return COPIED_SECONDS - (t - ui.copiedAt) + 0.01;
    return null;
  };

  const frame = () => {
    timer = null;
    const t = now();
    tweens.step(t - last);
    last = t;
    renderer.requestRender();
    const next = nextFrame(t);
    if (next !== null) timer = setTimeout(frame, next * 1000);
  };

  /** Draws again soon; called for every real change. */
  const schedule = () => {
    if (timer !== null) return;
    last = now();
    timer = setTimeout(frame, 0);
  };

  const target = () => {
    const state = tracker.state;
    if (!state) return;
    const keep = new Set<string>(["overall"]);
    tweens.target("overall", overall(state.steps) / 100);
    for (const step of state.steps) {
      keep.add(`step:${step.id}`);
      tweens.target(`step:${step.id}`, step.progress / 100);
    }
    for (const pull of tracker.pulls) {
      keep.add(`pull:${pull.name}`);
      tweens.target(`pull:${pull.name}`, pull.done ? 1 : pull.total > 0 ? pull.fetched / pull.total : 0);
    }
    tweens.retain(keep);
  };

  const stop = follow(server, {
    onState: (state) => {
      tracker.setLink("live", "", now());
      tracker.ingest(state, now());
      if (state.pairing_code && state.pairing_code !== code) {
        code = state.pairing_code;
        pairing = decodePairing(code);
        ui.codeAt = firstState ? null : now();
      }
      firstState = false;
      target();
      schedule();
    },
    onLink: (link, error) => {
      tracker.setLink(link, error, now());
      schedule();
    },
  });

  void podmanVersion().then((version) => {
    if (version && !facts.podman && !process.env.OMZ_TUI_DEMO_FACTS) {
      facts = { ...facts, podman: version };
      schedule();
    }
  });

  renderer.on("resize", schedule);
  // A late terminal reply can still report truecolor; switch once, then repaint.
  renderer.on("capabilities", () => {
    if (!screen.snap || !truecolor()) return;
    screen.snap = false;
    theme = base;
    schedule();
  });
  schedule();

  return new Promise<number>((resolve) => {
    let finished = false;
    const finish = async (exitCode: number) => {
      if (finished) return;
      finished = true;
      stop();
      if (timer !== null) clearTimeout(timer);
      renderer.destroy();
      await renderer.closed.catch(() => undefined);
      process.stdout.write(summary(tracker.state, code, pairing));
      resolve(exitCode);
    };
    renderer.keyInput.on("keypress", (key: KeyEvent) => {
      if (key.name === "q" || key.name === "escape" || (key.ctrl && key.name === "c")) void finish(0);
      else if (key.name === "c" && code) {
        renderer.copyToClipboardOSC52(code);
        ui.copiedAt = now();
        schedule();
      }
    });
    for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) process.on(signal, () => void finish(0));
  });
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(`omzero-tui: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);
