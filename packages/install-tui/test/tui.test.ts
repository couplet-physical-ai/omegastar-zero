import { describe, expect, test } from "bun:test";

import { DEMO_CODE, DEMO_FACTS, DEMO_TOKEN } from "../dev/demo";
import { end, PULLED, stateAt, timeline } from "../dev/scenario";
import { GridCanvas, wrap } from "../src/canvas";
import { describe as describeError, normalize, SseParser } from "../src/client";
import { overall, runningPulls, stalledOn, Tracker } from "../src/model";
import { Tweens } from "../src/motion";
import { balancedChunk, decodePairing, installUrl } from "../src/pairing";
import { qrRows } from "../src/qr";
import { summary } from "../src/summary";
import { CURATED, snap256, xterm } from "../src/palette";
import { DARK, for256, LIGHT, type Rgb } from "../src/theme";
import { asSetupState } from "../src/types";
import { draw } from "../src/view";
import { barCells, duration, spinnerFrame } from "../src/widgets";

const T0 = 1_700_000_000;

function replay(at: number, kind: "success" | "failure" = "success"): Tracker {
  const tracker = new Tracker();
  tracker.setLink("live", "", T0);
  for (let t = 0; t <= at; t += 0.25) tracker.ingest(stateAt(t, kind, DEMO_CODE), T0 + t);
  return tracker;
}

function screen(at: number, cols: number, rows: number, kind: "success" | "failure" = "success"): GridCanvas {
  const tracker = replay(at, kind);
  const canvas = new GridCanvas(cols, rows);
  draw(canvas, {
    tracker,
    facts: DEMO_FACTS,
    pairing: decodePairing(DEMO_CODE),
    code: DEMO_CODE,
    theme: DARK,
    tweens: new Tweens(),
    ui: { copiedAt: null, codeAt: null },
    now: T0 + at,
    server: "https://127.0.0.1:7443",
  });
  return canvas;
}

describe("bars", () => {
  test("fill to the nearest eighth of a cell", () => {
    expect(barCells(4, 0).join("")).toBe("    ");
    expect(barCells(4, 1).join("")).toBe("████");
    expect(barCells(4, 0.5).join("")).toBe("██  ");
    expect(barCells(4, 1 / 32).join("")).toBe("▏   ");
    expect(barCells(4, 0.25 + 3 / 32).join("")).toBe("█▍  ");
    expect(barCells(3, 7).join("")).toBe("███");
    expect(barCells(3, -1).join("")).toBe("   ");
  });
  test("spinner and durations", () => {
    expect(spinnerFrame(0)).toBe("⠋");
    expect(spinnerFrame(1 / 12)).toBe("⠙");
    expect(duration(42)).toBe("42s");
    expect(duration(125)).toBe("2m 05s");
    expect(duration(3725)).toBe("1h 02m");
  });
});

describe("state", () => {
  test("only well-formed states are accepted", () => {
    expect(asSetupState({ steps: [], done: "no" })).toBeNull();
    expect(asSetupState("x")).toBeNull();
    const state = asSetupState({ phase: "images", steps: [{ id: "images", status: "running", progress: 250 }, { id: 3 }], needs: "nope", done: false });
    expect(state?.steps).toEqual([{ id: "images", label: "images", status: "running", progress: 100, detail: "" }]);
    expect(state?.needs).toBeNull();
  });
  test("overall progress weighs the long steps more", () => {
    const steps = stateAt(0, "success", DEMO_CODE).steps.map((step) => ({ ...step, status: "pending" as const, progress: 0 }));
    expect(overall(steps)).toBe(0);
    const imagesDone = steps.map((step) => (step.id === "images" ? { ...step, status: "done" as const } : step));
    expect(overall(imagesDone)).toBe(30);
    expect(overall([])).toBe(0);
  });
});

describe("tracker", () => {
  test("follows each image download with its seconds", () => {
    const tracker = replay(40);
    expect(tracker.pulls.map((pull) => pull.name)).toEqual(["keycloak", "server", "docker-zulip", "memcached", "redis", "rabbitmq"]);
    expect(tracker.pulls.filter((pull) => !pull.done).map((pull) => [pull.name, pull.seconds])).toEqual([
      ["keycloak", 40],
      ["docker-zulip", 40],
    ]);
    expect(tracker.downloads()).toEqual({ done: 4, running: 2 });
  });
  test("reads the images detail the daemon sends", () => {
    expect(runningPulls("pulling keycloak 42s, docker-zulip 42s, redis 2s")).toEqual([
      { name: "keycloak", seconds: 42 },
      { name: "docker-zulip", seconds: 42 },
      { name: "redis", seconds: 2 },
    ]);
    expect(runningPulls("pulling keycloak 0s")).toEqual([{ name: "keycloak", seconds: 0 }]);
    for (const other of ["", "6 images pulled on the K3s node", "docker-zulip 412 of 974 MB", "pulling keycloak"]) expect(runningPulls(other)).toBeNull();
  });
  test("finished downloads are all marked done", () => {
    const tracker = replay(PULLED + 1);
    expect(tracker.pulls).toHaveLength(6);
    expect(tracker.pulls.every((pull) => pull.done)).toBe(true);
  });
  test("logs one line per image and per step change, not per byte", () => {
    const tracker = replay(40);
    const texts = tracker.log.map((line) => line.text);
    expect(texts).toContain("pulling keycloak");
    expect(texts).toContain("pulling zulip");
    expect(texts).toContain("waiting for the PostgreSQL connection string");
    expect(texts.filter((text) => text.startsWith("pulling keycloak"))).toHaveLength(1);
  });
  test("has an ETA only while work runs and nothing is asked", () => {
    expect(replay(40).eta()).toBeNull();
    const line = timeline();
    const busy = replay(line.keycloak[0] + 15);
    expect(busy.state?.needs).toBeNull();
    expect(busy.eta()).toBeGreaterThan(0);
    expect(replay(line.chat[1] + 2).eta()).toBeNull();
  });
  test("knows the install time only when it watched from the start", () => {
    expect(replay(end("success") + 1).installTime()).toBeCloseTo(end("success"), 0);
    const late = new Tracker();
    late.ingest(stateAt(120, "success", DEMO_CODE), T0 + 120);
    late.ingest(stateAt(end("success") + 1, "success", DEMO_CODE), T0 + 200);
    expect(late.state?.done).toBe(true);
    expect(late.installTime()).toBeNull();
  });

  test("a failed service with nothing running stops setup", () => {
    const failing = replay(end("failure") - 1, "failure");
    expect(failing.state && stalledOn(failing.state)?.id).toBe("zulip");
    const waiting = replay(5);
    expect(waiting.state && stalledOn(waiting.state)).toBeNull();
  });
});

describe("tweens", () => {
  test("ease toward real values, stop there, and never animate backwards", () => {
    const tweens = new Tweens();
    tweens.target("a", 0.2);
    expect(tweens.moving()).toBe(false);
    tweens.target("a", 0.6);
    expect(tweens.moving()).toBe(true);
    tweens.step(0.1);
    const mid = tweens.shown("a");
    expect(mid).toBeGreaterThan(0.2);
    expect(mid).toBeLessThan(0.6);
    tweens.step(5);
    expect(tweens.shown("a")).toBe(0.6);
    expect(tweens.moving()).toBe(false);
    tweens.target("a", 0.1);
    expect(tweens.shown("a")).toBe(0.1);
    expect(tweens.moving()).toBe(false);
  });
});

describe("screen", () => {
  test("80x24 shows the whole code, every step and the keys", () => {
    const text = screen(40, 80, 24).toText();
    const compact = text.replace(/[\s│]/g, "");
    expect(compact).toContain(DEMO_CODE);
    for (const label of ["Download service images", "Connect the database", "Start Keycloak", "4 more steps"]) expect(text).toContain(label);
    expect(text).toMatch(/zulip +downloading +40s/);
    expect(text).toContain("q quit");
    expect(text).toContain("waiting for you");
  });
  test("wide screens show downloads, system facts and activity side by side", () => {
    const text = screen(40, 140, 45).toText();
    expect(text).toMatch(/keycloak +downloading +40s/);
    expect(text).toMatch(/zulip +downloading +40s/);
    expect(text).toContain("SYSTEM");
    expect(text).toContain("work-server");
    expect(text).toContain("ACTIVITY");
    expect(text).toContain(installUrl(decodePairing(DEMO_CODE)!));
  });
  test("system facts leave out loopback addresses", () => {
    const tracker = replay(10);
    const canvas = new GridCanvas(140, 45);
    const pairing = { hosts: ["203.0.113.7", "127.0.0.1"], port: 7443, token: "t", fingerprint: "f" };
    draw(canvas, { tracker, facts: { ...DEMO_FACTS, ips: ["10.0.0.5", "::1"] }, pairing, code: DEMO_CODE, theme: DARK, tweens: new Tweens(), ui: { copiedAt: null, codeAt: null }, now: T0 + 10, server: "" });
    const address = canvas.toText().split("\n").find((line) => line.includes("address")) ?? "";
    expect(address).toContain("203.0.113.7  10.0.0.5");
    expect(address).not.toContain("127.0.0.1");
    expect(address).not.toContain("::1");
  });

  test("the final screens say what next", () => {
    const done = screen(end("success") + 1, 100, 30).toText();
    expect(done).toContain("Omegastar Zero is ready");
    expect(done).toContain("omzero status");
    const failed = screen(end("failure"), 100, 30, "failure").toText();
    expect(failed).toContain("Start Zulip failed");
    expect(failed).toContain("again to retry");
    expect(failed).toContain("omzero install");
  });
  test("every size fits without writing outside the grid", () => {
    for (const [cols, rows] of [[60, 20], [80, 24], [100, 30], [120, 40], [140, 45], [200, 60]] as const) {
      for (const at of [0, 40, 100, 130, end("success") + 1]) {
        const canvas = screen(at, cols, rows);
        expect(canvas.toText().split("\n")).toHaveLength(rows);
      }
    }
  });
});

describe("256 colours", () => {
  const curated = new Set(CURATED.map((index) => xterm(index).join(",")));

  test("the xterm palette values are the standard ones", () => {
    expect(xterm(16)).toEqual([0, 0, 0]);
    expect(xterm(67)).toEqual([95, 135, 175]);
    expect(xterm(231)).toEqual([255, 255, 255]);
    expect(xterm(232)).toEqual([8, 8, 8]);
    expect(xterm(255)).toEqual([238, 238, 238]);
  });

  test("steel blue stays blue and grey stays grey, never lavender or cyan", () => {
    // The colours the nearest-colour mapping turned lavender (146) and cyan (74) on the real VM.
    for (const color of [[0xa9, 0xb8, 0xcf], [0x8f, 0xb4, 0xe3], [0x6f, 0x9b, 0xd1]] as Rgb[]) {
      const [r, g, b] = snap256(color);
      expect(b).toBeGreaterThan(r);
      expect(g).toBeLessThan(b);
      expect([xterm(146), xterm(147), xterm(74), xterm(103)].map(String)).not.toContain(String([r, g, b]));
    }
    const [r, g, b] = snap256([0xc3, 0xc9, 0xd1]);
    expect(Math.max(r, g, b) - Math.min(r, g, b)).toBeLessThan(12);
  });

  test("a 256-colour theme uses only curated entries and no gradients", () => {
    for (const base of [DARK, LIGHT]) {
      const theme = for256(base);
      expect(theme.gradients).toBe(false);
      for (const value of Object.values(theme)) if (Array.isArray(value)) expect(curated.has(value.join(","))).toBe(true);
    }
  });

  test("on 256 colours bars are one colour and the wordmark is two-tone", () => {
    const theme = for256(DARK);
    const tracker = replay(45);
    const canvas = new GridCanvas(140, 45);
    draw(canvas, { tracker, facts: DEMO_FACTS, pairing: decodePairing(DEMO_CODE), code: DEMO_CODE, theme, tweens: new Tweens(), ui: { copiedAt: null, codeAt: null }, now: T0 + 45, server: "" });
    const overallRow = canvas.toText().split("\n").findIndex((line) => line.includes("Overall"));
    const fills = new Set<string>();
    for (let x = 0; x < 140; x++) {
      const cell = canvas.cell(x, overallRow);
      if (cell && "█▉▊▋▌▍▎▏".includes(cell.ch) && cell.ch !== " ") fills.add(cell.fg.join(","));
    }
    expect([...fills]).toEqual([theme.accent.join(",")]);
    const mark = new Set<string>();
    for (let y = 0; y < 8; y++) for (let x = 0; x < 140; x++) {
      const cell = canvas.cell(x, y);
      if (cell && cell.ch !== " ") mark.add(cell.fg.join(","));
    }
    expect(mark.has(theme.markFrom.join(","))).toBe(true);
    expect(mark.has(theme.markTo.join(","))).toBe(true);
    expect(mark.size).toBeLessThanOrEqual(3);
  });
});

describe("client", () => {
  test("SSE events are split on blank lines, across chunks", () => {
    const events: string[] = [];
    const parser = new SseParser((data) => events.push(data));
    parser.push('data: {"a":');
    parser.push("1}\n\n: keep-alive\n\ndata: x\r\ndata: y\r\n\r\nevent: other\n");
    expect(events).toEqual(['{"a":1}', "x\ny"]);
  });
  test("fingerprints compare without colons or case", () => {
    expect(normalize("AB:cd:01")).toBe("abcd01");
    expect(describeError(Object.assign(new Error("x"), { code: "ECONNREFUSED" }))).toContain("refused");
  });
});

describe("pairing", () => {
  test("decodes the code and builds the install link", () => {
    const pairing = decodePairing(`${DEMO_CODE.slice(0, 30)}\n  ${DEMO_CODE.slice(30)}`);
    expect(pairing?.token).toBe(DEMO_TOKEN);
    expect(pairing && installUrl(pairing)).toBe(`https://203.0.113.7:7443/install#t=${DEMO_TOKEN}`);
    expect(installUrl({ hosts: ["2001:db8::1"], port: 7443, token: "t", fingerprint: "f" })).toBe("https://[2001:db8::1]:7443/install#t=t");
    expect(decodePairing("OMZ1-!!!")).toBeNull();
    expect(decodePairing("nope")).toBeNull();
  });
  test("wraps the code into even lines", () => {
    const lines = balancedChunk("x".repeat(239), 84);
    expect(lines.map((line) => line.length)).toEqual([80, 80, 79]);
    expect(wrap("one two three", 7)).toEqual(["one two", "three"]);
  });
  test("QR rows are square and drawn with half blocks", () => {
    const rows = qrRows("https://203.0.113.7:7443/install#t=abc");
    expect(rows.length).toBeGreaterThan(10);
    expect(new Set(rows.map((row) => row.length)).size).toBe(1);
    expect(rows.join("")).toMatch(/^[█▀▄ ]+$/);
  });
  test("the summary left in the terminal keeps the code on one line", () => {
    const state = stateAt(10, "success", DEMO_CODE);
    const text = summary(state, DEMO_CODE, decodePairing(DEMO_CODE));
    expect(text.split("\n")).toContain(DEMO_CODE);
    expect(text).toContain("omzero install --watch");
    expect(summary(stateAt(end("success") + 1, "success", DEMO_CODE), DEMO_CODE, decodePairing(DEMO_CODE))).toContain("ready");
  });
});
