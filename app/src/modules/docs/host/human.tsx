// The small human-readable helpers and controls the Docs views use: times, sizes, shortcuts, a segmented
// switch, icon buttons, a copy button and a disclosure.

import { useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { Check, ChevronRight, Copy as CopyIcon, type LucideIcon } from "lucide-react";
import { isMac } from "./helpers";

export { MenuButton, type MenuButtonProps, type MenuItemDef } from "./menuButton";

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

type Ts = string | number | Date | null | undefined;
const toMs = (ts: Ts): number | null => {
  if (ts === null || ts === undefined || ts === "") return null;
  const t = ts instanceof Date ? ts.getTime() : typeof ts === "number" ? ts : Date.parse(ts);
  return Number.isFinite(t) ? t : null;
};
const fmt = (t: number, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", o).format(t);
const dayKey = (t: number) => {
  const d = new Date(t);
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000;
};
const clock = (t: number) => fmt(t, { hour: "2-digit", minute: "2-digit", hour12: false });

export interface WhenText {
  rel: string;
  abs: string;
  iso: string;
}

/** A moment relative to now ("12 min ago", "Yesterday 14:05", "Oct 3") and in full. Empty strings for no input. */
export function when(ts: Ts, opts: { now?: number } = {}): WhenText {
  const t = toMs(ts);
  if (t === null) return { rel: "", abs: "", iso: "" };
  const now = opts.now ?? Date.now();
  const abs = fmt(t, { weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
  return { rel: relative(t, now), abs, iso: new Date(t).toISOString() };
}

function relative(t: number, now: number): string {
  const s = (now - t) / 1000;
  const days = dayKey(now) - dayKey(t);
  if (s >= 0) {
    if (s < 60) return "just now";
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 6 * 3600) return `${Math.floor(s / 3600)} h ago`;
  } else if (-s < 3600) {
    return -s < 60 ? "in a moment" : `in ${Math.ceil(-s / 60)} min`;
  }
  if (days === 0) return `Today ${clock(t)}`;
  if (days === 1) return `Yesterday ${clock(t)}`;
  if (days === -1) return `Tomorrow ${clock(t)}`;
  if (days > 1 && days < 7) return `${fmt(t, { weekday: "short" })} ${clock(t)}`;
  const sameYear = fmt(t, { year: "numeric" }) === fmt(now, { year: "numeric" });
  return fmt(t, sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
}

/** "Ada Lovelace" gives "AL", "ada" gives "AD". */
export function initialsOf(name: string): string {
  const w = name.replace(/\([^)]*\)/g, " ").trim().split(/\s+/).filter(Boolean);
  const a = w[0] ?? "";
  const z = w.at(-1) ?? "";
  if (!a) return "?";
  return (w.length > 1 ? (a[0] ?? "") + (z[0] ?? "") : a.slice(0, 2)).toUpperCase();
}

/** 1234567 gives "1.2 MB" ("" for nothing). */
export function bytes(n: number | null | undefined): string {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return "";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 ? Math.round(v) : Math.round(v * 10) / 10} ${units[i]}`;
}

const FILE_KINDS: [RegExp, string][] = [
  [/pdf/, "PDF"], [/^image\/|\.(png|jpe?g|gif|webp|heic|svg)$/, "Image"], [/^video\/|\.(mp4|mov|webm)$/, "Video"], [/^audio\//, "Audio"],
  [/spreadsheet|excel|csv|\.(xlsx?|csv)$/, "Spreadsheet"], [/word|\.(docx?)$/, "Document"], [/presentation|powerpoint|\.(pptx?)$/, "Slides"],
  [/json|\.json$/, "Data (JSON)"], [/markdown|\.(md)$/, "Notes"], [/^text\/|\.(txt|log)$/, "Text"], [/zip|tar|gzip|\.(zip|tgz|gz)$/, "Archive"],
];

/** A file's type in one word from its content type and name. */
export function fileKind(contentType?: string | null, name?: string | null): string {
  const hay = `${(contentType ?? "").toLowerCase()} ${(name ?? "").toLowerCase()}`.trim();
  if (!hay) return "File";
  for (const [re, word] of FILE_KINDS) if (hay.split(" ").some((h) => re.test(h))) return word;
  return "File";
}

const KEY_MAC: Record<string, string> = { mod: "⌘", cmd: "⌘", meta: "⌘", ctrl: "⌃", control: "⌃", shift: "⇧", alt: "⌥", option: "⌥", enter: "↩", return: "↩", esc: "Esc", escape: "Esc", backspace: "⌫", delete: "⌦", tab: "⇥", up: "↑", down: "↓", left: "←", right: "→", space: "Space" };
const KEY_PC: Record<string, string> = { mod: "Ctrl", cmd: "Ctrl", meta: "Win", ctrl: "Ctrl", control: "Ctrl", shift: "Shift", alt: "Alt", option: "Alt", enter: "Enter", return: "Enter", esc: "Esc", escape: "Esc", backspace: "Backspace", delete: "Delete", tab: "Tab", up: "↑", down: "↓", left: "←", right: "→", space: "Space" };
const MAC_ORDER = ["⌃", "⌥", "⇧", "⌘"];

/** A shortcut in the platform's notation: "mod+shift+c" is "⇧⌘C" on macOS, "Ctrl+Shift+C" elsewhere. */
export function keys(combo: string | null | undefined, mac = isMac()): string {
  if (!combo) return "";
  const parts = combo.split("+").map((k) => k.trim().toLowerCase()).filter(Boolean);
  const map = mac ? KEY_MAC : KEY_PC;
  const out = parts.map((k) => map[k] ?? (k.length === 1 ? k.toUpperCase() : k.charAt(0).toUpperCase() + k.slice(1)));
  if (!mac) return out.join("+");
  // oxlint-disable-next-line unicorn/no-array-sort -- sorts an array this code owns, as in the Folio source
  const mods = out.filter((k) => MAC_ORDER.includes(k)).sort((a, b) => MAC_ORDER.indexOf(a) - MAC_ORDER.indexOf(b));
  return mods.join("") + out.filter((k) => !MAC_ORDER.includes(k)).join("");
}

export interface SegmentOption<V extends string> {
  value: V;
  label: ReactNode;
  count?: number;
  hint?: string;
}

/** A row of toggle buttons (aria-pressed); `label` names the group. */
export function Segmented<V extends string>({ options, value, onChange, label, keepZero, size, className }: { options: readonly SegmentOption<V>[]; value: V; onChange(v: V): void; label: string; keepZero?: boolean; size?: "sm"; className?: string }) {
  const shown = options.filter((o) => keepZero || o.count !== 0 || o.value === value);
  return (
    <div className={cx("h-seg", size === "sm" && "sm", className)} role="group" aria-label={label}>
      {shown.map((o) => (
        <button key={o.value} type="button" className={cx("h-seg-btn", o.count === 0 && "zero")} aria-pressed={o.value === value} title={o.hint} onClick={() => onChange(o.value)}>
          {o.label}
          {typeof o.count === "number" && <span className="h-seg-n">{o.count.toLocaleString("en-US")}</span>}
        </button>
      ))}
    </div>
  );
}

/** An icon-only button named by `label` (aria-label and tooltip). */
export function IconButton({ icon: Icon, label, onClick, disabled, pressed, size = 15, className }: { icon: LucideIcon; label: string; onClick?(e: MouseEvent<HTMLButtonElement>): void; disabled?: boolean; pressed?: boolean; size?: number; className?: string }) {
  return (
    <button type="button" className={cx("btn ghost icon", className)} aria-label={label} title={label} aria-pressed={pressed} disabled={disabled} onClick={onClick}>
      <Icon size={size} aria-hidden />
    </button>
  );
}

/** Copies `value` and says "Copied" for a moment; `icon` makes it icon-only. */
export function CopyButton({ value, label = "Copy", done = "Copied", icon, className }: { value: string; label?: string; done?: string; icon?: boolean; className?: string }) {
  const [ok, setOk] = useState(false);
  useEffect(() => {
    if (!ok) return;
    const t = window.setTimeout(() => setOk(false), 1400);
    return () => window.clearTimeout(t);
  }, [ok]);
  const copy = () => {
    void navigator.clipboard?.writeText(value).then(() => setOk(true), () => setOk(false));
  };
  const Icon = ok ? Check : CopyIcon;
  if (icon)
    return (
      <button type="button" className={cx("btn ghost icon", className)} aria-label={ok ? done : label} title={ok ? done : label} onClick={copy}>
        <Icon size={14} aria-hidden />
      </button>
    );
  return (
    <button type="button" className={cx("btn", ok && "h-copied", className)} onClick={copy} aria-live="polite">
      <Icon size={14} aria-hidden />
      {ok ? done : label}
    </button>
  );
}

/** A closed-by-default disclosure for ids and details (native details, so keyboard and find-in-page work). */
export function MoreDetails({ children, label = "More details", open, onOpenChange, className }: { children: ReactNode; label?: ReactNode; open?: boolean; onOpenChange?(open: boolean): void; className?: string }) {
  if (children === null || children === undefined || children === false) return null;
  return (
    <details className={cx("h-more h-details", className)} open={open} onToggle={onOpenChange ? (e) => onOpenChange((e.currentTarget as HTMLDetailsElement).open) : undefined}>
      <summary>
        <ChevronRight size={13} aria-hidden className="h-more-chev" />
        {label}
      </summary>
      <div className="h-details-body">{children}</div>
    </details>
  );
}
