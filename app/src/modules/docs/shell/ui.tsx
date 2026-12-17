// Small pieces every Docs view shares: a page's glyph, a person, a relative time, the restricted lock, and the
// empty, error and no-access states in people's words. Neutral only: state is a glyph plus the word's colour.

import type { ReactNode } from "react";
import { Bot, FileText, Lock } from "lucide-react";
import { asConnectError } from "../host/connect";
import { initialsOf, when } from "../host/human";
import type { PersonRef } from "../data/types";
import "./docs.css";

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

/** A page's icon: its emoji, else a quiet page glyph. */
export function PageGlyph({ icon, size = 15, className }: { icon?: string | null; size?: number; className?: string }) {
  if (icon) return <span className={cx("dx-emoji", className)} style={{ fontSize: size - 1, width: size, height: size }} aria-hidden>{icon}</span>;
  return <FileText size={size} className={cx("dx-glyph", className)} aria-hidden />;
}

/** The lock a restricted page wears (only some people can read it). */
export function Restricted({ size = 12, label = "Only some people can see this page" }: { size?: number; label?: string }) {
  return (
    <span className="dx-lock" title={label} aria-label={label} role="img">
      <Lock size={size} aria-hidden />
    </span>
  );
}

/** Who wrote something whose author was deleted (People keeps nothing about them). */
export const DELETED_USER = "Deleted user";

/** A person's photo, else their initials, at `size` px. */
export function Avatar({ person, size = 20, className }: { person: Pick<PersonRef, "name" | "email" | "avatar_url"> | null | undefined; size?: number; className?: string }) {
  const name = person?.name || person?.email || DELETED_USER;
  const style = { width: size, height: size, fontSize: Math.max(9, Math.round(size * 0.42)) };
  if (person?.avatar_url) return <img className={cx("dx-avatar", className)} src={person.avatar_url} alt="" style={style} title={name} draggable={false} />;
  return (
    <span className={cx("dx-avatar", className)} style={style} title={name} aria-hidden>
      {initialsOf(name)}
    </span>
  );
}

/** A person's name as people say it (else their email); a deleted author is a deleted user. */
export const personLabel = (p: Pick<PersonRef, "name" | "email"> | null | undefined) => (p?.name || p?.email || DELETED_USER).trim();

/** Who wrote something: "Ada", "Scribe for Ada", or the agent alone when it writes for no person (candidate A:
 *  a service key bound to an agent); never empty or "undefined". */
export function writerLabel(person: Pick<PersonRef, "name" | "email"> | null | undefined, agent: { name?: string | null } | null | undefined): string {
  const a = agent?.name?.trim() || (agent ? "An agent" : "");
  if (!person && a) return a;
  return a ? `${a} for ${personLabel(person)}` : personLabel(person);
}

/** A writer's mark: their photo or initials; an agent writing for no person gets the agent glyph. */
export function WriterMark({ person, agent, size = 20, className }: { person: Pick<PersonRef, "name" | "email" | "avatar_url"> | null | undefined; agent?: { name?: string | null } | null; size?: number; className?: string }) {
  if (person || !agent) return <Avatar person={person} size={size} className={className} />;
  return (
    <span className={cx("dx-avatar dx-avatar-agent", className)} style={{ width: size, height: size }} title={writerLabel(null, agent)} aria-hidden>
      <Bot size={Math.round(size * 0.6)} />
    </span>
  );
}

/** "3 min ago" with the exact time on hover. */
export function Ago({ ts, className }: { ts: string | null | undefined; className?: string }) {
  if (!ts) return null;
  const w = when(ts);
  return (
    <time className={cx("dx-ago", className)} dateTime={w.iso} title={w.abs}>
      {w.rel}
    </time>
  );
}

/** An empty list or page, said plainly, with at most one action. */
export function DocsEmpty({ title, children, action, className }: { title: ReactNode; children?: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <div className={cx("dx-empty", className)} role="status">
      <div className="dx-empty-title">{title}</div>
      {children && <div className="dx-empty-body">{children}</div>}
      {action && <div className="dx-empty-action">{action}</div>}
    </div>
  );
}

export type DocsProblemKind = "no-access" | "sso" | "signed-out" | "offline" | "gone" | "busy" | "other";

/** What went wrong, in Docs' terms (API.md §15: 404 hides existence, 403 docs_verified_required wants SSO). */
export function problemKind(error: unknown): DocsProblemKind {
  const e = asConnectError(error);
  if (e.code === "docs_verified_required") return "sso";
  if (e.status === 401 || e.code === "unauthorized") return "signed-out";
  if (e.status === 404 || e.code === "not_found") return "no-access";
  if (e.code === "network" || e.code === "timeout") return "offline";
  if (e.status === 503 && /^docs_[a-z_]+_busy$/.test(e.code)) return "busy";
  return "other";
}

const WORDS: Record<DocsProblemKind, [string, string]> = {
  "no-access": ["This page isn't available to you", "It may have been deleted, or it's restricted to some people. You can ask for access."],
  sso: ["Sign in with single sign-on to use Docs", "Docs needs your company sign-in, so it knows which spaces and pages are yours."],
  "signed-out": ["You're signed out", "Sign in again to see Docs."],
  offline: ["Can't reach Omega Star", "Check your connection or VPN. Pages you opened before still show."],
  gone: ["This page was moved to the trash", "Someone with edit access can restore it from the trash."],
  other: ["Docs hit a problem", "Try again. If it keeps happening, tell the Omega Star team."],
  busy: ["Omega Star is busy", "It took too long to answer, twice. Try again in a moment."],
};

/** An error as a Docs state: no-access with "Request access", SSO sign-in, offline, or a retry. A list view passes
 *  `missing`, its sentence for a 404: a list route never 404s, so that is a server without the route yet. */
export function DocsProblem({ error, kind, onRetry, onRequestAccess, onSignIn, what, missing, className }: {
  error?: unknown; kind?: DocsProblemKind; onRetry?(): void; onRequestAccess?(): void; onSignIn?(): void; what?: string; missing?: string; className?: string;
}) {
  if (missing && !kind && asConnectError(error).status === 404) return <DocsEmpty className={cx("dx-problem", className)} title={missing}>This Omega Star server doesn't have it yet.</DocsEmpty>;
  const k = kind ?? problemKind(error);
  const [title, body] = WORDS[k];
  const action =
    k === "no-access" && onRequestAccess ? <button type="button" className="btn" onClick={onRequestAccess}>Request access</button>
    : (k === "sso" || k === "signed-out") && onSignIn ? <button type="button" className="btn primary" onClick={onSignIn}>Sign in</button>
    : onRetry && k !== "no-access" && k !== "gone" ? <button type="button" className="btn" onClick={onRetry}>Try again</button>
    : null;
  const head = what && k === "no-access" ? `${what} isn't available to you` : what && k === "busy" ? `${what} is busy` : title;
  return <DocsEmpty className={cx("dx-problem", className)} title={head} action={action}>{body}</DocsEmpty>;
}

/** Present while a host popover or dialog is up: the editor's selection menu stays away (its `data-os-popover` rule). */
export const PopoverMark = () => <span hidden data-os-popover="" />;

/** Placeholder rows while a list loads: still (nothing moves while waiting). */
export function Skeleton({ rows = 3, className }: { rows?: number; className?: string }) {
  return (
    <div className={cx("dx-skeleton", className)} aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => <span key={i} className="dx-skeleton-row" style={{ width: `${70 - ((i * 17) % 35)}%` }} />)}
    </div>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
