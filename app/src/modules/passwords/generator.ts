// Random passwords from the platform's cryptographic generator, without modulo bias.

export interface GeneratorOptions {
  length: number;
  lower: boolean;
  upper: boolean;
  digits: boolean;
  symbols: boolean;
}

export const DEFAULT_OPTIONS: GeneratorOptions = { length: 20, lower: true, upper: true, digits: true, symbols: true };

const SETS = {
  lower: "abcdefghijkmnopqrstuvwxyz",
  upper: "ABCDEFGHJKLMNPQRSTUVWXYZ",
  digits: "23456789",
  symbols: "!@#$%^&*-_=+?",
} as const;

type SetName = keyof typeof SETS;

export const MIN_LENGTH = 8;
export const MAX_LENGTH = 128;

type Fill = (out: Uint32Array<ArrayBuffer>) => Uint32Array<ArrayBuffer>;

/** A uniform integer in `[0, bound)`. */
export function randomBelow(bound: number, random: Fill = (out) => crypto.getRandomValues(out)): number {
  const limit = 2 ** 32 - (2 ** 32 % bound);
  const sample = new Uint32Array(1);
  for (;;) {
    const value = random(sample)[0] ?? 0;
    if (value < limit) return value % bound;
  }
}

function pick(chars: string): string {
  return chars[randomBelow(chars.length)] ?? "";
}

/** A password with at least one character from every chosen set; lowercase letters when nothing is chosen. */
export function generatePassword(options: GeneratorOptions = DEFAULT_OPTIONS): string {
  const chosen = (Object.keys(SETS) as SetName[]).filter((name) => options[name]);
  const sets = chosen.length > 0 ? chosen.map((name) => SETS[name]) : [SETS.lower];
  const length = Math.min(MAX_LENGTH, Math.max(MIN_LENGTH, Math.round(options.length), sets.length));
  const all = sets.join("");
  const chars = sets.map(pick);
  while (chars.length < length) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomBelow(i + 1);
    [chars[i], chars[j]] = [chars[j] ?? "", chars[i] ?? ""];
  }
  return chars.join("");
}
