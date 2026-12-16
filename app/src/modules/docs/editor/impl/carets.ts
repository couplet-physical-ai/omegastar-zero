// Remote carets and selections. The colour comes from the person (#rrggbb, validated by CollaborationCaret).
// `client` and `agent` are set by presence.ts (saneState), never taken from a peer's own `user` object.
type CaretUser = { name?: string; color?: string; agent?: { name?: string } | null; client?: number; dim?: boolean };

const name = (v: unknown) => (typeof v === "string" ? v.slice(0, 60) : "");
export const caretLabel = (u: CaretUser) => (name(u.agent?.name) ? `${name(u.agent?.name)} (agent)` : name(u.name) || "Someone");
export const isHex = (c: unknown): c is string => typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c);

const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const channel = (n: number, shift: number) => lin(((n >> shift) & 255) / 255);

/** WCAG relative luminance of #rrggbb. */
export function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  return 0.2126 * channel(n, 16) + 0.7152 * channel(n, 8) + 0.0722 * channel(n, 0);
}

/** White or black text, whichever contrasts more with the person's colour (never below 4.58:1). */
export function inkOn(hex: string): string {
  const l = luminance(hex);
  return 1.05 / (l + 0.05) >= (l + 0.05) / 0.05 ? "#ffffff" : "#000000";
}

// A label shows while its person acts. y-tiptap reuses the caret DOM (keyed by client), so presence.ts reports
// activity here and one timer takes `data-active` off again; no per-frame work.
const IDLE_MS = 3000;
const activeUntil = new Map<number, number>();
let timer: ReturnType<typeof setTimeout> | null = null;

function paint(client: number, on: boolean): void {
  document.querySelectorAll(`.os-caret[data-client="${client}"]`).forEach((el) => el.toggleAttribute("data-active", on));
}

function sweep(): void {
  timer = null;
  const now = Date.now();
  for (const [client, until] of activeUntil) {
    if (until > now) continue;
    activeUntil.delete(client);
    paint(client, false);
  }
  schedule();
}

function schedule(): void {
  if (timer || !activeUntil.size) return;
  timer = setTimeout(sweep, Math.max(0, Math.min(...activeUntil.values()) - Date.now()));
}

/** A peer's caret moved or they typed: their label shows for the next few seconds. */
export function markActive(client: number): void {
  activeUntil.set(client, Date.now() + IDLE_MS);
  paint(client, true);
  schedule();
}

/** A peer's focus left the editor (dimmed, no label) or came back; y-tiptap reuses the caret's DOM, so it is set here. */
export function markDim(client: number, on: boolean): void {
  document.querySelectorAll(`.os-caret[data-client="${client}"]`).forEach((el) => el.toggleAttribute("data-dim", on));
}

export function markGone(client: number): void {
  activeUntil.delete(client);
  if (activeUntil.size || !timer) return;
  clearTimeout(timer);
  timer = null;
}

const isActive = (client: number) => (activeUntil.get(client) ?? 0) > Date.now();

export function caretElement(u: Record<string, unknown>): HTMLElement {
  const user = u as CaretUser;
  const caret = document.createElement("span");
  caret.className = "os-caret";
  caret.style.setProperty("--caret", isHex(user.color) ? user.color : "transparent");
  if (isHex(user.color)) caret.style.setProperty("--caret-ink", inkOn(user.color));
  if (typeof user.client === "number") {
    caret.dataset.client = String(user.client);
    caret.toggleAttribute("data-active", isActive(user.client));
    caret.toggleAttribute("data-dim", !!user.dim);
  }
  caret.setAttribute("aria-hidden", "true");
  const tag = document.createElement("span");
  tag.className = "os-caret-label";
  tag.textContent = caretLabel(user);
  caret.append(tag);
  return caret;
}

/** A peer's selection at low alpha in their colour; hovering it shows their caret label (multiplayer.ts). */
export function selectionAttrs(u: Record<string, unknown>): Record<string, string> {
  const color = isHex(u.color) ? u.color : "#888888";
  const attrs: Record<string, string> = { style: `background-color: ${color}33`, class: "os-remote-selection" };
  if (typeof u.client === "number") attrs["data-client"] = String(u.client);
  return attrs;
}
