import { type ReactNode, useEffect, useRef } from "react";
import { createPortal } from "react-dom";

import { useAuthedSrc } from "../../api/useAuthedSrc";
import { useMedia } from "../../shell/useMedia";
import { Avatar as KitAvatar, Dialog } from "../../ui";

import { emojiChar } from "./emoji";
import type { PresenceState } from "./reducer";

export function Avatar({
  name,
  url,
  size = 32,
  presence,
}: {
  name: string;
  url: string | null;
  size?: number;
  presence?: PresenceState;
}) {
  const src = useAuthedSrc(url);
  return (
    <span className="chat-avatar" style={{ width: size, height: size }}>
      <KitAvatar name={name} src={src ?? null} size={size} />
      {presence ? <PresenceDot state={presence} /> : null}
    </span>
  );
}

export function PresenceDot({ state }: { state: PresenceState }) {
  return <span className={`chat-presence chat-presence-${state}`} title={state} />;
}

function RealmEmoji({ name, path }: { name: string; path: string }) {
  const src = useAuthedSrc(path);
  return src ? <img className="chat-emoji-img" src={src} alt={`:${name}:`} title={name} /> : <span className="chat-emoji-img" title={name} />;
}

export function EmojiGlyph({ code, name, realmUrl }: { code?: string; name: string; realmUrl?: string }) {
  if (realmUrl) return <RealmEmoji name={name} path={realmUrl} />;
  const char = code ? emojiChar(code) : "";
  return (
    <span className="chat-emoji" title={name} role="img" aria-label={name}>
      {char || `:${name}:`}
    </span>
  );
}

/** A small anchored panel that closes on outside click or Escape. */
export function Popover({
  onClose,
  children,
  className = "",
  style,
  anchor,
}: {
  onClose: () => void;
  children: ReactNode;
  className?: string;
  style?: React.CSSProperties;
  /** Float above everything at this rectangle (rendered into the document body). */
  anchor?: DOMRect;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) onClose();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    const t = setTimeout(() => document.addEventListener("mousedown", onDown), 0);
    document.addEventListener("keydown", onKey);
    return () => {
      clearTimeout(t);
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);
  const panel = (
    <div ref={ref} className={`chat-popover ${className}`} style={anchor ? { ...floatAt(anchor), ...style } : style} role="dialog">
      {children}
    </div>
  );
  return anchor ? createPortal(<div className="chat-float">{panel}</div>, document.body) : panel;
}

const FLOAT_W = 320;
const FLOAT_H = 340;

/** Fixed position for a floating panel next to `anchor`: below if it fits, else above; kept on screen. */
export function floatAt(anchor: DOMRect, width = FLOAT_W, height = FLOAT_H, view = { w: window.innerWidth, h: window.innerHeight }) {
  const below = anchor.bottom + 4;
  const top = below + height <= view.h ? below : Math.max(8, anchor.top - height - 4);
  const left = Math.min(Math.max(8, anchor.right - width), view.w - width - 8);
  return { position: "fixed" as const, top, left };
}

/** The shell's phone breakpoint: there menus and small panels rise from the bottom as sheets. */
export const PHONE = "(max-width: 640px)";

export function usePhone(): boolean {
  return useMedia(PHONE);
}

export function Modal({
  title,
  onClose,
  children,
  footer,
  width = 480,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  width?: number;
}) {
  return (
    <Dialog open onClose={onClose} title={title} footer={footer} wide={width > 520}>
      {children}
    </Dialog>
  );
}

const PATHS: Record<string, string> = {
  close: "M4 4l8 8M12 4l-8 8",
  back: "M10 3L5 8l5 5",
  plus: "M8 3v10M3 8h10",
  hash: "M6 2.5L5 13.5M11 2.5l-1 11M2.5 6h11M2 10h11",
  lock: "M4.5 7V5a3.5 3.5 0 017 0v2M3.5 7h9v6.5h-9z",
  search: "M7 12A5 5 0 107 2a5 5 0 000 10zM10.5 10.5L14 14",
  smile: "M8 14.5A6.5 6.5 0 108 1.5a6.5 6.5 0 000 13zM5.5 9.5s1 1.5 2.5 1.5 2.5-1.5 2.5-1.5M6 6.5h.01M10 6.5h.01",
  thread: "M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z",
  edit: "M10.5 2.5l3 3-8 8h-3v-3z",
  trash: "M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 9h6l.5-9",
  bell: "M4 11V7a4 4 0 018 0v4l1 1.5H3zM6.5 14h3",
  bellOff: "M4 11V7a4 4 0 016.5-3.1M12 7v4l1 1.5H5M6.5 14h3M2.5 2.5l11 11",
  attach: "M10.5 4.5l-5 5a1.5 1.5 0 002 2l5.5-5.5a3 3 0 00-4-4L3.5 7.5a4.5 4.5 0 006.5 6.5l4-4",
  send: "M2.5 8L13.5 2.5 11 13.5 8 9zM8 9l5.5-6.5",
  bold: "M4.5 2.5h4a2.75 2.75 0 010 5.5h-4zM4.5 8h4.5a2.75 2.75 0 010 5.5H4.5z",
  italic: "M7 2.5h5M4 13.5h5M10 2.5l-4 11",
  code: "M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5",
  link: "M7 9a3 3 0 004.2.3l2-2a3 3 0 00-4.2-4.2l-1 1M9 7a3 3 0 00-4.2-.3l-2 2a3 3 0 004.2 4.2l1-1",
  list: "M6 4h8M6 8h8M6 12h8M2.5 4h.01M2.5 8h.01M2.5 12h.01",
  quote: "M3 5h4v4H5l-1 3M9 5h4v4h-2l-1 3",
  at: "M10.5 8a2.5 2.5 0 11-5 0 2.5 2.5 0 015 0zM10.5 8v1a2 2 0 004 0V8a6.5 6.5 0 10-2.5 5.1",
  more: "M3.5 8h.01M8 8h.01M12.5 8h.01",
  leave: "M6.5 2.5h-4v11h4M10 5l3 3-3 3M13 8H6",
  archive: "M2 3h12v3H2zM3 6v7.5h10V6M6.5 9h3",
  users: "M6 7a2.5 2.5 0 100-5 2.5 2.5 0 000 5zM1.5 13.5c0-2.5 2-4 4.5-4s4.5 1.5 4.5 4M11 2.5a2.5 2.5 0 010 4.5M12.5 9.7c1.3.6 2 1.9 2 3.8",
  arrowDown: "M8 3v10M4 9l4 4 4-4",
  camera: "M2 5h3l1.5-2h3L11 5h3v8H2zM8 11.5a2.5 2.5 0 100-5 2.5 2.5 0 000 5z",
};

export function Icon({ name, size = 16 }: { name: keyof typeof PATHS | string; size?: number }) {
  return (
    <svg className="chat-icon" width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d={PATHS[name] ?? ""} stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

const TIME = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const DAY = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric" });
const DAY_YEAR = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" });

export function formatTime(seconds: number): string {
  return TIME.format(new Date(seconds * 1000));
}

const startOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

export function formatDay(seconds: number, now = Date.now()): string {
  const date = new Date(seconds * 1000);
  const today = new Date(now);
  const diff = Math.round((startOf(today) - startOf(date)) / 86400000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  return date.getFullYear() === today.getFullYear() ? DAY.format(date) : DAY_YEAR.format(date);
}

export function dayKey(seconds: number): string {
  const d = new Date(seconds * 1000);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}
