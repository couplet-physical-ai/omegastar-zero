// The Share dialog's small pieces: a principal's mark (people round, groups square), a grant row, Copy link, the
// refusal line, and a confirm-in-place whose Escape cancels the question instead of closing the dialog.

import { memo, useEffect, useRef, useState, type ReactNode, type SelectHTMLAttributes } from "react";
import { BadgeCheck, Bot, Building2, Check, CircleAlert, Link2, Network, Users, UsersRound, X, type LucideIcon } from "lucide-react";
import { IconButton } from "../../host/human";
import { writeClipboard } from "../../host/shell";
import { LEVELS, type Grant, type Level, type PrincipalKind } from "../../data/types";
import { Avatar } from "../ui";
import { LEVEL_WORDS, principalLabel, principalSub } from "./summary";
import type { Refusal } from "./access";
import "./share.css";

const GLYPHS: Record<Exclude<PrincipalKind, "person">, LucideIcon> = { everyone: Building2, department: Network, team: Users, group: UsersRound, role: BadgeCheck, agent: Bot };

/** A person's photo or initials; a group's glyph in a rounded square, so groups never pass for people. */
export function Mark({ kind, label, email, avatar, size = 28 }: { kind: PrincipalKind; label: string; email?: string | null; avatar?: string | null; size?: number }) {
  if (kind === "person") return <Avatar person={{ name: label, email: email ?? "", avatar_url: avatar ?? null }} size={size} />;
  const Glyph = GLYPHS[kind];
  return (
    <span className="dx-mark" style={{ width: size, height: size }} aria-hidden>
      <Glyph size={Math.round(size * 0.5)} />
    </span>
  );
}

export interface LevelSelectProps extends Omit<SelectHTMLAttributes<HTMLSelectElement>, "value" | "onChange"> {
  value: Level;
  onChange(l: Level): void;
  label: string;
  levels?: readonly Level[];
}

/** A level choice; the rest of the props (a form field's id and aria wiring) go on the select. */
export function LevelSelect({ value, onChange, label, levels = LEVELS, className, ...rest }: LevelSelectProps) {
  return (
    <select {...rest} className={`field dx-level ${className ?? ""}`} aria-label={label} value={value} onChange={(e) => onChange(e.target.value as Level)}>
      {levels.map((l) => (
        <option key={l} value={l}>
          {LEVEL_WORDS[l]}
        </option>
      ))}
    </select>
  );
}

export interface GrantRowProps {
  grant: Grant;
  you?: boolean;
  /** Absent: read-only (the level reads as words). */
  onLevel?(principal: string, level: Level): void;
  onRemove?(principal: string): void;
  /** Read-only under editable rows: keep the level column where the selects are. */
  pad?: boolean;
}

export const GrantRow = memo(function GrantRow({ grant, you, onLevel, onRemove, pad }: GrantRowProps) {
  const name = principalLabel(grant);
  const sub = principalSub(grant);
  return (
    <li className="dx-grant">
      <Mark kind={grant.kind} label={name} email={grant.person?.email} avatar={grant.person?.avatar_url} />
      <div className="dx-grant-who">
        <span className="dx-grant-name" title={name}>
          {name}
          {you && <span className="dx-grant-you"> (you)</span>}
        </span>
        {sub && <span className="dx-grant-sub">{sub}</span>}
      </div>
      {onLevel ? <LevelSelect value={grant.level} label={`Access for ${name}`} onChange={(l) => onLevel(grant.principal, l)} /> : <span className="dx-level-word">{LEVEL_WORDS[grant.level]}</span>}
      {onRemove ? <IconButton icon={X} label={`Remove ${name}`} onClick={() => onRemove(grant.principal)} className="dx-grant-remove" /> : onLevel || pad ? <span className="dx-grant-gap" aria-hidden /> : null}
    </li>
  );
});

/** Copies `value` with the clipboard that works here (desktop or web) and says "Copied" for a moment. */
export function CopyLink({ label, value }: { label: string; value: string }) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = window.setTimeout(() => setDone(false), 1400);
    return () => window.clearTimeout(t);
  }, [done]);
  return (
    <button type="button" className="btn" title={value} onClick={() => void writeClipboard(value).then(setDone)}>
      {done ? <Check aria-hidden /> : <Link2 aria-hidden />}
      <span aria-live="polite">{done ? "Copied" : label}</span>
    </button>
  );
}

/** Why a change didn't stick and what to do about it; the glyph carries the colour, the words stay readable. */
export function RefusalLine({ refusal }: { refusal: Refusal | null }) {
  if (!refusal) return null;
  return (
    <p className="dx-share-problem" role="alert">
      <CircleAlert size={14} aria-hidden />
      <span>
        <b>{refusal.title}</b> {refusal.hint}
      </span>
    </p>
  );
}

/** "Remove restriction" → "Everyone in Engineering will see it. [Remove restriction] [Cancel]", in place. */
export function AskFirst({ label, question, onConfirm, children }: { label: string; question: ReactNode; onConfirm(): void; children?: ReactNode }) {
  const [asking, setAsking] = useState(false);
  const box = useRef<HTMLDivElement | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const was = useRef(false);
  useEffect(() => {
    const el = box.current;
    if (!asking) {
      if (was.current) trigger.current?.focus();
      was.current = false;
      return;
    }
    was.current = true;
    el?.querySelector<HTMLButtonElement>("button")?.focus();
    // Native, so it runs before the dialog's own Escape (which would close everything).
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setAsking(false);
    };
    el?.addEventListener("keydown", key);
    return () => el?.removeEventListener("keydown", key);
  }, [asking]);
  if (!asking) {
    return (
      <div className="dx-share-act">
        <button ref={trigger} type="button" className="btn" onClick={() => setAsking(true)}>
          {label}
        </button>
        {children}
      </div>
    );
  }
  return (
    <div ref={box} className="dx-share-act" role="group" aria-label={label}>
      <span className="dx-share-q">{question}</span>
      <button type="button" className="btn danger" onClick={() => (setAsking(false), onConfirm())}>
        {label}
      </button>
      <button type="button" className="btn ghost" onClick={() => setAsking(false)}>
        Cancel
      </button>
    </div>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
