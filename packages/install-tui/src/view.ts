import type { Canvas } from "./canvas";
import { BOLD, hline, wrap, write, writeRight } from "./canvas";
import type { Facts } from "./facts";
import { imageName, isRunning, type LogKind, needHint, needText, NEED_STEP, overall, type Pull, stalledOn, type Tracker } from "./model";
import type { Tweens } from "./motion";
import { balancedChunk, chunk, installUrl, type Pairing, serverUrl } from "./pairing";
import { qrRows } from "./qr";
import { mix, type Rgb, type Theme } from "./theme";
import type { Step } from "./types";
import { clock, drawBar, duration, megabytes, spinnerFrame } from "./widgets";
import { drawWordmark, size as markSize, variantFor } from "./wordmark";

export interface Ui {
  /** When `c` copied the code (seconds); the confirmation shows for a moment. */
  copiedAt: number | null;
  /** When the pairing code first arrived; it fades in once. */
  codeAt: number | null;
}

export interface View {
  tracker: Tracker;
  facts: Facts;
  pairing: Pairing | null;
  code: string | null;
  theme: Theme;
  tweens: Tweens;
  ui: Ui;
  /** Seconds since the epoch. */
  now: number;
  /** Where the screen reads from, for the connecting screen. */
  server: string;
}

export const COPIED_SECONDS = 2.5;
export const REVEAL_SECONDS = 0.6;

/** Below this many columns the screen is one column. */
const WIDE = 100;

/** A view and the canvas it is drawn on. */
type Ctx = View & { cv: Canvas };

interface Line {
  /** Lower numbers stay longest when rows run out. */
  prio: number;
  /** A pending step's row, which may fold into "N more steps". */
  pending?: boolean;
  draw: (y: number) => void;
}

/** Keeps the lines that fit in `rows`, dropping the highest priorities first (the lowest line among equals). */
export function fitLines<T extends { prio: number }>(lines: T[], rows: number): T[] {
  let kept = [...lines];
  while (kept.length > Math.max(0, rows)) {
    const worst = Math.max(...kept.map((line) => line.prio));
    const index = kept.map((line) => line.prio).lastIndexOf(worst);
    kept = kept.filter((_, i) => i !== index);
  }
  return kept;
}

/** Fits the step list; pending steps that do not fit become one "N more steps" line. */
function fitSteps(v: Ctx, lines: Line[], rows: number, x: number): Line[] {
  const pending = lines.filter((line) => line.pending).length;
  const kept = fitLines(lines, rows);
  if (kept.filter((line) => line.pending).length === pending) return kept;
  const fewer = fitLines(lines, rows - 1);
  const hidden = pending - fewer.filter((line) => line.pending).length;
  return [...fewer, { prio: 0, draw: (y) => write(v.cv, x + 4, y, `${hidden} more step${hidden === 1 ? "" : "s"}`, v.theme.faint) }];
}

function glyphFor(step: Step, waiting: boolean, v: Ctx): { glyph: string; color: Rgb } {
  const { theme } = v;
  if (step.status === "done") return { glyph: "✓", color: theme.ok };
  if (step.status === "failed") return { glyph: "✗", color: theme.err };
  if (waiting) return { glyph: "◆", color: theme.warn };
  if (step.status === "running") {
    const live = v.tracker.link === "live";
    return { glyph: live ? spinnerFrame(v.tracker.busyAt(v.now)) : "•", color: theme.accent };
  }
  return { glyph: "·", color: theme.faint };
}

function section(v: Ctx, x: number, y: number, w: number, title: string, right = ""): void {
  const { theme } = v;
  const end = write(v.cv, x, y, title.toUpperCase(), theme.dim, { attrs: BOLD });
  const rightStart = right ? x + w - right.length : x + w;
  hline(v.cv, end + 1, y, Math.max(0, rightStart - end - 2), theme.rule);
  if (right) write(v.cv, rightStart, y, right, theme.faint);
}

/** Bars for running work: the accent gradient. Finished downloads settle into a quiet grey. */
const accentBar = (theme: Theme) => ({ from: theme.accent, to: theme.accentHi, track: theme.track, flat: !theme.gradients });

/** Where step bars start and end in a list `w` wide at `x`; download bars share the same column. */
function barColumn(x: number, w: number): { labelW: number; barX: number; barEnd: number } {
  const labelW = Math.min(26, w - 24);
  const barX = x + 4 + labelW + 2;
  return { labelW, barX, barEnd: x + w - 11 };
}

function pullLines(v: Ctx, pulls: Pull[], x: number, w: number): Line[] {
  const { theme, tweens } = v;
  const { labelW, barX, barEnd } = barColumn(x, w);
  const right = x + w;
  return pulls.map((pull) => ({
    prio: pull.done ? 5 : 1,
    draw: (y: number) => {
      const bytes = pull.done ? `${Math.round(pull.total)} MB` : `${Math.round(pull.fetched)} / ${Math.round(pull.total)} MB`;
      const bytesX = writeRight(v.cv, x + 4 + labelW, y, bytes, pull.done ? theme.faint : theme.fg);
      write(v.cv, x + 6, y, imageName(pull.name), pull.done ? theme.faint : theme.dim, { max: Math.max(0, bytesX - x - 7) });
      if (pull.done) {
        hline(v.cv, barX, y, barEnd - barX, mix(theme.track, theme.faint, 0.7), "━");
        writeRight(v.cv, right, y, "done", theme.faint);
        return;
      }
      const fraction = pull.total > 0 ? tweens.shown(`pull:${pull.name}`, pull.fetched / pull.total) : 0;
      drawBar(v.cv, barX, y, barEnd - barX, fraction, accentBar(theme));
      if (pull.speed !== null) writeRight(v.cv, right, y, `${pull.speed.toFixed(1)} MB/s`, theme.dim);
    },
  }));
}

function downloadSummary(v: Ctx): string {
  const { fetched, total, speed } = v.tracker.downloads();
  const left = total !== null && speed ? (total - fetched) / Math.max(0.1, speed) : null;
  const amount = total ? `${megabytes(fetched)} of about ${megabytes(total)}` : megabytes(fetched);
  return left !== null ? `${amount}  ·  about ${duration(Math.ceil(left / 5) * 5)} left` : amount;
}

function stepLines(v: Ctx, x: number, w: number): Line[] {
  const state = v.tracker.state;
  if (!state) return [];
  const { theme, tweens } = v;
  const lines: Line[] = [];
  const waitingStep = state.needs ? NEED_STEP[state.needs] : null;
  const { labelW, barX, barEnd } = barColumn(x, w);
  const right = x + w;
  for (const step of state.steps) {
    const waiting = step.id === waitingStep && step.status !== "running" && step.status !== "done";
    const pending = step.status === "pending" && !waiting;
    const { glyph, color } = glyphFor(step, waiting, v);
    lines.push({
      prio: pending ? 3 : 0,
      pending,
      draw: (y) => {
        write(v.cv, x + 1, y, glyph, color, { attrs: BOLD });
        write(v.cv, x + 4, y, step.label, pending ? theme.faint : theme.fg, { max: labelW, attrs: step.status === "running" || waiting ? BOLD : 0 });
        if (step.status === "running" && step.progress === 0) {
          writeRight(v.cv, right, y, "running", theme.accent);
          return;
        }
        if (step.status === "running") {
          const pulling = step.id === "images" && v.tracker.pulls.length > 0;
          if (barEnd - barX >= 6 && !pulling) drawBar(v.cv, barX, y, barEnd - barX, tweens.shown(`step:${step.id}`, step.progress / 100), accentBar(theme));
          writeRight(v.cv, right, y, `${Math.round(step.progress)}%`, theme.accent, { attrs: BOLD });
          return;
        }
        if (waiting) {
          writeRight(v.cv, right, y, "waiting for you", theme.warn);
          return;
        }
        const word = step.status === "done" ? "done" : step.status === "failed" ? "failed" : "";
        if (!word) return;
        writeRight(v.cv, right, y, word, step.status === "done" ? theme.ok : theme.err);
        const dx = x + 4 + Math.min(labelW, step.label.length) + 3;
        if (step.status === "done" && step.detail && right - word.length - 2 - dx >= 12) {
          write(v.cv, dx, y, step.detail, theme.faint, { max: right - word.length - 2 - dx });
        }
      },
    });
    const indent = x + 6;
    if (step.status === "running" && step.id === "images" && v.tracker.pulls.length > 0) {
      lines.push(...pullLines(v, v.tracker.pulls, x, w));
      lines.push({ prio: 4, draw: (y) => write(v.cv, indent, y, downloadSummary(v), theme.dim, { max: w - 6 }) });
    } else if (step.status === "running" && step.detail) {
      lines.push({ prio: 1, draw: (y) => write(v.cv, indent, y, step.detail, theme.dim, { max: w - 6 }) });
    } else if (step.status === "failed" && step.detail && stalledOn(state)?.id !== step.id) {
      wrap(step.detail, w - 6)
        .slice(0, 3)
        .forEach((text, index) => lines.push({ prio: index === 0 ? 0 : 2, draw: (y) => write(v.cv, indent, y, text, theme.fg) }));
    } else if (waiting && state.needs) {
      const need = state.needs;
      lines.push({ prio: 2, draw: (y) => write(v.cv, indent, y, needHint(need), theme.dim, { max: w - 6 }) });
    }
  }
  return lines;
}

const LOG_GLYPH: Record<LogKind, string> = { run: "▸", done: "✓", fail: "✗", wait: "◆", info: "•" };

function logColor(kind: LogKind, theme: Theme): Rgb {
  return { run: theme.accent, done: theme.ok, fail: theme.err, wait: theme.warn, info: theme.faint }[kind];
}

function timeOfDay(seconds: number): string {
  const date = new Date(seconds * 1000);
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}

function activityLines(v: Ctx, x: number, w: number, rows: number): Line[] {
  const { theme } = v;
  return v.tracker.log.slice(-Math.max(0, rows)).map((line) => ({
    prio: 6,
    draw: (y: number) => {
      let col = x;
      if (w >= 40) col = write(v.cv, col, y, timeOfDay(line.at), theme.faint) + 2;
      col = write(v.cv, col, y, LOG_GLYPH[line.kind], logColor(line.kind, theme)) + 1;
      write(v.cv, col, y, line.text, theme.dim, { max: x + w - col });
    },
  }));
}

function factRows(v: Ctx): [string, string][] {
  const f = v.facts;
  const loopback = (host: string) => host.startsWith("127.") || host === "::1" || host === "localhost";
  const ips = [...new Set([...(v.pairing?.hosts ?? []), ...(f.ips ?? [])])].filter((host) => !loopback(host));
  const rows: [string, string | undefined][] = [
    ["host", f.host],
    ["address", ips.join("  ") || undefined],
    ["system", f.os],
    ["cpu", f.cpu],
    ["memory", f.memory],
    ["disk", f.disk],
    ["podman", f.podman],
  ];
  return rows.filter((row): row is [string, string] => Boolean(row[1]));
}

function factLines(v: Ctx, x: number, w: number): Line[] {
  const { theme } = v;
  return factRows(v).map(([key, value]) => ({
    prio: 6,
    draw: (y: number) => {
      write(v.cv, x, y, key, theme.faint);
      write(v.cv, x + 10, y, value, theme.fg, { max: w - 10 });
    },
  }));
}

/** A neutral grey frame with its title in plain text and an optional hint at the top right. */
function frame(v: Ctx, x: number, y: number, w: number, h: number, title: string, right: { text: string; color: Rgb } | null): void {
  const { theme, cv } = v;
  cv.put(x, y, "╭", theme.frame);
  cv.put(x + 1, y, "─", theme.frame);
  const titleEnd = write(cv, x + 3, y, title, theme.fg, { attrs: BOLD });
  const rightStart = right ? x + w - 3 - right.text.length : x + w - 1;
  hline(cv, titleEnd + 1, y, Math.max(0, rightStart - titleEnd - 2), theme.frame);
  if (right) {
    write(cv, rightStart, y, right.text, right.color);
    cv.put(x + w - 2, y, "─", theme.frame);
  }
  cv.put(x + w - 1, y, "╮", theme.frame);
  for (let row = y + 1; row < y + h - 1; row += 1) {
    cv.put(x, row, "│", theme.frame);
    cv.put(x + w - 1, row, "│", theme.frame);
  }
  cv.put(x, y + h - 1, "╰", theme.frame);
  hline(cv, x + 1, y + h - 1, w - 2, theme.frame);
  cv.put(x + w - 1, y + h - 1, "╯", theme.frame);
}

interface Band {
  height: number;
  draw: (y: number) => void;
}

interface BandRow {
  text: string;
  color: Rgb;
  attrs?: number;
  /** A glyph before the text. */
  glyph?: [string, Rgb];
  /** A dim label before the text. */
  label?: string;
  /** More text after the main text, each part in its own colour. */
  tail?: { text: string; color: Rgb; attrs?: number }[];
}

function band(v: Ctx, x: number, w: number, rows: BandRow[], title: string, hint: { text: string; color: Rgb } | null, pad: number): Band {
  return {
    height: rows.length + 2,
    draw: (y) => {
      frame(v, x, y, w, rows.length + 2, title, hint);
      const end = x + w - 1 - pad;
      rows.forEach((row, index) => {
        const at = y + 1 + index;
        let col = x + 1 + pad;
        if (row.glyph) col = write(v.cv, col, at, row.glyph[0], row.glyph[1], { attrs: BOLD }) + 2;
        if (row.label) col = write(v.cv, col, at, row.label, v.theme.dim);
        col = write(v.cv, col, at, row.text, row.color, { attrs: row.attrs ?? 0, max: end - col });
        for (const part of row.tail ?? []) col = write(v.cv, col, at, part.text, part.color, { attrs: part.attrs ?? 0, max: end - col });
      });
    },
  };
}

const blank = (theme: Theme): BandRow => ({ text: "", color: theme.fg });

/**
 * The pairing code in a neutral frame. Code rows hold nothing but the code, so a mouse selection copies it.
 * `level` 0 is airy; 1 drops the padding rows; 2 also drops what the rest of the screen already says.
 */
function pairingBand(v: Ctx, x: number, w: number, level: 0 | 1 | 2): Band | null {
  const { theme, code, pairing, tracker } = v;
  if (!code) return null;
  const pad = w >= 110 ? 5 : w >= 76 ? 3 : 2;
  const inner = w - 2 - pad * 2;
  const link = pairing ? installUrl(pairing) : null;
  const label = ["In a browser  ", "or open  ", ""].find((candidate) => link !== null && candidate.length + link.length <= inner);
  const need = tracker.state?.needs ?? null;
  const reveal = v.ui.codeAt === null ? 1 : Math.min(1, (v.now - v.ui.codeAt) / REVEAL_SECONDS);
  const rows: BandRow[] = [];
  if (level === 0) rows.push(blank(theme));
  for (const line of balancedChunk(code, Math.min(inner, 84))) rows.push({ text: line, color: mix(theme.frame, theme.code, reveal), attrs: BOLD });
  if (level < 2) rows.push(blank(theme));
  rows.push({ text: "Paste this code into the Omegastar Zero app.", color: theme.fg });
  if (link && label !== undefined) rows.push({ label, text: link, color: theme.accent });
  else if (link && level < 2) {
    rows.push({ text: "Or follow along in a browser:", color: theme.dim });
    for (const line of chunk(link, inner)) rows.push({ text: line, color: theme.accent });
  }
  if (need && level < 2) {
    if (level === 0) rows.push(blank(theme));
    rows.push({ glyph: ["◆", theme.warn], text: `The server waits for ${needText(need)}.`, color: theme.fg });
  }
  if (level === 0) rows.push(blank(theme));
  const copied = v.ui.copiedAt !== null && v.now - v.ui.copiedAt < COPIED_SECONDS;
  return band(v, x, w, rows, "Pair the app", copied ? { text: "✓ copied", color: theme.ok } : { text: "c  copy", color: theme.faint }, pad);
}

/** The success or failure screen, when setup has finished or stopped. */
function finalBand(v: Ctx, x: number, w: number): Band | null {
  const { theme, tracker } = v;
  const state = tracker.state;
  if (!state) return null;
  const pad = w >= 110 ? 5 : w >= 76 ? 3 : 2;
  const inner = w - 2 - pad * 2;
  if (state.done) {
    const domain = state.steps.find((step) => step.id === "domain" && step.status === "done");
    const fromDomain = domain?.detail.match(/^https:\/\/[^\s;]+/)?.[0];
    const url = fromDomain ?? (v.pairing ? serverUrl(v.pairing.hosts[0] ?? "127.0.0.1", v.pairing.port) : "");
    const took = tracker.installTime();
    const steps: BandRow[] = [{ text: "Open the Omegastar Zero app and sign in with the admin account you created.", color: theme.fg }];
    if (url) steps.push({ text: "Or sign in from a browser at ", color: theme.fg, tail: [{ text: url, color: theme.accent }] });
    steps.push({ text: "Invite people, connect services and turn on modules from the app.", color: theme.fg });
    steps.push({ text: "Check on the server any time with ", color: theme.fg, tail: [{ text: "omzero status", color: theme.fg, attrs: BOLD }] });
    const rows: BandRow[] = [
      blank(theme),
      { glyph: ["✓", theme.ok], text: "Omegastar Zero is ready", color: theme.fg, attrs: BOLD, tail: took !== null ? [{ text: `   installed in ${duration(took)}`, color: theme.dim }] : undefined },
      blank(theme),
      ...steps.map((row, index) => ({ ...row, glyph: [String(index + 1), theme.faint] as [string, Rgb] })),
      blank(theme),
    ];
    return band(v, x, w, rows, "Ready", { text: "q  exit", color: theme.faint }, pad);
  }
  const failed = stalledOn(state);
  if (!failed) return null;
  const rows: BandRow[] = [
    blank(theme),
    { glyph: ["✗", theme.err], text: `${failed.label} failed`, color: theme.fg, attrs: BOLD },
    blank(theme),
    ...wrap(failed.detail || "The step failed without a message.", inner)
      .slice(0, 6)
      .map((text) => ({ text, color: theme.fg })),
    blank(theme),
    { text: "Run ", color: theme.dim, tail: [{ text: "omzero install", color: theme.fg, attrs: BOLD }, { text: " again to retry.", color: theme.dim }] },
    { text: "Logs: ", color: theme.dim, tail: [{ text: "journalctl -u omegastar-zero", color: theme.fg, attrs: BOLD }] },
    blank(theme),
  ];
  return band(v, x, w, rows, "Setup stopped", { text: "q  exit", color: theme.faint }, pad);
}

function overallText(v: Ctx): { text: string; color: Rgb } {
  const { tracker, theme, now } = v;
  const state = tracker.state;
  if (!state) return { text: "", color: theme.dim };
  if (state.done) {
    const took = tracker.installTime();
    return { text: took !== null ? `done in ${duration(took)}` : "done", color: theme.ok };
  }
  if (stalledOn(state)) return { text: "stopped", color: theme.err };
  if (tracker.link === "lost") return { text: "reconnecting", color: theme.warn };
  if (state.needs) return { text: "waiting for you", color: theme.warn };
  const eta = tracker.eta();
  if (eta !== null) return { text: `about ${duration(Math.ceil(eta / 5) * 5)} left`, color: theme.dim };
  if (isRunning(state)) return { text: clock(tracker.busyAt(now)), color: theme.faint };
  return { text: "", color: theme.dim };
}

function drawHeader(v: Ctx, x: number, y: number, w: number, h: number): number {
  const { theme, tracker, facts } = v;
  const variant = variantFor(w, h);
  drawWordmark(v.cv, x, y, variant, theme);
  const row = y + markSize(variant).height + (variant === "full" || variant === "split" ? 1 : 0);
  let col = write(v.cv, x, row, "Server setup", theme.fg, { attrs: BOLD });
  for (const part of [facts.host, facts.os]) {
    if (!part || x + w - 20 - col < 8) continue;
    col = write(v.cv, col, row, "  ·  ", theme.faint);
    col = write(v.cv, col, row, part, theme.dim, { max: x + w - 20 - col });
  }
  const status =
    tracker.link === "live"
      ? { glyph: "●", color: theme.ok, word: "connected", wordColor: theme.dim }
      : tracker.link === "lost"
        ? { glyph: "○", color: theme.warn, word: "reconnecting", wordColor: theme.warn }
        : { glyph: "○", color: theme.faint, word: "connecting", wordColor: theme.dim };
  const start = writeRight(v.cv, x + w, row, status.word, status.wordColor);
  write(v.cv, start - 2, row, status.glyph, status.color);
  return row + 1;
}

function drawFooter(v: Ctx, x: number, w: number, h: number): void {
  const { theme, tracker, tweens } = v;
  const state = tracker.state;
  const y = h - 2;
  const label = "Overall";
  const pct = state ? overall(state.steps) : 0;
  const info = overallText(v);
  const infoW = Math.max(16, info.text.length);
  const barX = x + label.length + 2;
  const barW = Math.max(4, w - label.length - 2 - 6 - infoW - 3);
  write(v.cv, x, y, label, theme.fg, { attrs: BOLD });
  const stopped = state ? stalledOn(state) !== null : false;
  const colors = state?.done
    ? { from: theme.gradients ? mix(theme.ok, theme.track, 0.3) : theme.ok, to: theme.ok, track: theme.track }
    : stopped
      ? { from: mix(theme.track, theme.faint, 0.6), to: mix(theme.track, theme.dim, 0.6), track: theme.track, flat: !theme.gradients }
      : accentBar(theme);
  drawBar(v.cv, barX, y, barW, tweens.shown("overall", pct / 100), colors);
  writeRight(v.cv, barX + barW + 6, y, `${Math.floor(pct)}%`, theme.fg, { attrs: BOLD });
  writeRight(v.cv, x + w, y, info.text, info.color);
  const keys: [string, string][] = state?.done ? [["q", "exit"]] : state && stalledOn(state) ? [["q", "quit"]] : [["q", "quit (setup keeps running)"]];
  if (v.code && !state?.done) keys.push(["c", "copy the pairing code"]);
  let col = x;
  for (const [key, text] of keys) {
    col = write(v.cv, col, h - 1, key, theme.fg, { attrs: BOLD }) + 1;
    col = write(v.cv, col, h - 1, text, theme.faint) + 4;
  }
}

function drawConnecting(v: Ctx, x: number, y: number, w: number): void {
  const { theme, tracker } = v;
  write(v.cv, x, y, tracker.link === "lost" ? "Cannot reach the server yet; trying again." : "Connecting to the server…", theme.fg, { attrs: BOLD });
  write(v.cv, x, y + 1, v.server, theme.dim);
  if (tracker.linkError) {
    wrap(tracker.linkError, w)
      .slice(0, 3)
      .forEach((line, index) => write(v.cv, x, y + 3 + index, line, theme.faint));
  }
}

function qrLines(v: Ctx, rows: string[], x: number): Line[] {
  return rows.map((row) => ({
    prio: 7,
    draw: (y: number) => {
      [...row].forEach((ch, col) => {
        if (ch !== " ") v.cv.put(x + col, y, ch, v.theme.fg);
      });
    },
  }));
}

/** The right-hand column of the wide layout: the machine, a QR code of the browser link when there is room, the log. */
function drawSide(v: Ctx, x: number, y: number, w: number, bottom: number, gap: number): void {
  const state = v.tracker.state;
  let row = y;
  const facts = factLines(v, x, w);
  if (facts.length > 0) {
    section(v, x, row, w, "System");
    const shown = fitLines(facts, Math.max(0, bottom - row - 6 - gap));
    shown.forEach((line, index) => line.draw(row + 1 + gap + index));
    row += shown.length + 2 + gap;
  }
  const link = v.pairing && state && !state.done && !stalledOn(state) ? installUrl(v.pairing) : null;
  const qr = link ? qrRows(link, v.theme.mode === "dark") : [];
  if (qr.length > 0 && bottom - row - 1 - gap >= qr.length + 6 && w >= (qr[0]?.length ?? w) + 2) {
    section(v, x, row, w, "Scan to follow along");
    qrLines(v, qr, x).forEach((line, index) => line.draw(row + 1 + gap + index));
    row += qr.length + 2 + gap;
  }
  if (bottom - row - 1 - gap >= 2) {
    section(v, x, row, w, "Activity");
    activityLines(v, x, w, bottom - row - 1 - gap).forEach((line, index) => line.draw(row + 1 + gap + index));
  }
}

/** Draws the whole screen. Pure: the same view and canvas size always give the same cells. */
export function draw(canvas: Canvas, view: View): void {
  const v: Ctx = { ...view, cv: canvas };
  const W = canvas.width;
  const H = canvas.height;
  const wide = W >= WIDE;
  const margin = W >= 120 ? 4 : W >= 90 ? 3 : 2;
  const x = margin;
  const w = W - 2 * margin;
  const roomy = H >= 34;
  let y = drawHeader(v, x, roomy ? 1 : 0, w, H);
  drawFooter(v, x, w, H);
  const bottom = H - 3;
  const state = v.tracker.state;
  if (!state) {
    drawConnecting(v, x, y + 1, w);
    return;
  }
  if (roomy) y += 1;
  const body = state.steps.length + (wide ? 2 : 0);
  let top = finalBand(v, x, w);
  if (!top && !state.done) {
    const levels = ([0, 1, 2] as const).map((level) => pairingBand(v, x, w, level));
    top = levels.find((candidate) => candidate && candidate.height + 1 + body <= bottom - y) ?? levels[2] ?? null;
  }
  if (top && y + top.height <= bottom - 3) {
    top.draw(y);
    y += top.height + (bottom - y - top.height > body ? 1 : 0);
  }
  if (wide) {
    const gutter = W >= 130 ? 6 : 4;
    const leftW = Math.floor((w - gutter) * (W >= 130 ? 0.6 : 0.62));
    const done = state.steps.filter((step) => step.status === "done").length;
    const gap = bottom - y >= body + 4 ? 1 : 0;
    section(v, x, y, leftW, "Steps", `${done} of ${state.steps.length} done`);
    fitSteps(v, stepLines(v, x, leftW), bottom - y - 1 - gap, x).forEach((line, index) => line.draw(y + 1 + gap + index));
    drawSide(v, x + leftW + gutter, y, w - leftW - gutter, bottom, gap);
    return;
  }
  const rows = bottom - y;
  const steps = stepLines(v, x, w);
  const lines: Line[] = [...steps];
  const spare = rows - steps.filter((line) => line.prio <= 3).length;
  if (spare >= 5) {
    lines.push({ prio: 6, draw: () => undefined });
    lines.push({ prio: 6, draw: (row) => section(v, x, row, w, "Activity") });
    lines.push(...activityLines(v, x, w, Math.min(8, spare - 2)));
  }
  fitSteps(v, lines, rows, x).forEach((line, index) => line.draw(y + index));
}
