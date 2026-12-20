/**
 * Space keys. A team key is an upper-case letter and then 1 to 15 upper-case letters or digits
 * (`^[A-Z][A-Z0-9]{1,15}$`). A personal key is `~`, a lower-case letter or digit, and up to 63 of `[a-z0-9._-]`
 * (`^~[a-z0-9][a-z0-9._-]{0,63}$`).
 *
 * Keys are URL path segments, so accepted keys also exclude `/`, `?`, `#`, `%` and spaces.
 */
/** The longest team key. */
export const MAX_TEAM_KEY = 16;
/** The longest personal key, its `~` included. */
export const MAX_PERSONAL_KEY = 65;

function bytes(k: string | Uint8Array): Uint8Array {
  return typeof k === "string" ? new TextEncoder().encode(k) : k;
}

function upper(b: number): boolean {
  return b >= 0x41 && b <= 0x5a;
}

function digit(b: number): boolean {
  return b >= 0x30 && b <= 0x39;
}

function lowerOrDigit(b: number): boolean {
  return (b >= 0x61 && b <= 0x7a) || digit(b);
}

function personalTail(b: number): boolean {
  return lowerOrDigit(b) || b === 0x2e || b === 0x5f || b === 0x2d;
}

/** A team key, such as `ENG` or `Q4PLAN`. */
export function isTeamKey(k: string | Uint8Array): boolean {
  const key = bytes(k);
  if (key.length < 2 || key.length > MAX_TEAM_KEY || !upper(key[0]!)) return false;
  for (let i = 1; i < key.length; i++) {
    const b = key[i]!;
    if (!upper(b) && !digit(b)) return false;
  }
  return true;
}

/** A personal key, such as `~ana.ruiz`. */
export function isPersonalKey(k: string | Uint8Array): boolean {
  const key = bytes(k);
  if (key.length < 2 || key.length > MAX_PERSONAL_KEY || key[0] !== 0x7e) return false;
  if (!lowerOrDigit(key[1]!)) return false;
  for (let i = 2; i < key.length; i++) {
    if (!personalTail(key[i]!)) return false;
  }
  return true;
}
