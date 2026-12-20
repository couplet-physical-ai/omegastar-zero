import { describe, expect, test } from "bun:test";
import {
  MAX_PERSONAL_KEY,
  MAX_TEAM_KEY,
  isPersonalKey,
  isTeamKey,
} from "./keys.ts";

interface ByteClass {
  name: string;
  bytes: number[];
}

function classes(): ByteClass[] {
  return [
    { name: "upper", bytes: Array.from({ length: 26 }, (_, i) => 0x41 + i) },
    { name: "lower", bytes: Array.from({ length: 26 }, (_, i) => 0x61 + i) },
    { name: "digit", bytes: Array.from({ length: 10 }, (_, i) => 0x30 + i) },
    { name: "tail punctuation", bytes: [0x2e, 0x5f, 0x2d] },
    { name: "tilde", bytes: [0x7e] },
    { name: "path syntax", bytes: [0x2f, 0x3f, 0x23, 0x25, 0x20] },
    {
      name: "other ASCII",
      bytes: Array.from({ length: 0x80 }, (_, b) => b).filter(
        (b) => !((b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || (b >= 0x30 && b <= 0x39) || [0x2e, 0x5f, 0x2d, 0x7e, 0x2f, 0x3f, 0x23, 0x25, 0x20].includes(b)),
      ),
    },
    { name: "non-ASCII", bytes: Array.from({ length: 0x80 }, (_, i) => 0x80 + i) },
  ];
}

function teamOracle(k: Uint8Array): boolean {
  if (k.length < 2 || k.length > 16 || !isUpper(k[0]!)) return false;
  for (let i = 1; i < k.length; i++) {
    const b = k[i]!;
    if (!isUpper(b) && !isDigit(b)) return false;
  }
  return true;
}

function personalOracle(k: Uint8Array): boolean {
  if (k.length < 2 || k.length > 65 || k[0] !== 0x7e || !isLowerOrDigit(k[1]!)) return false;
  for (let i = 2; i < k.length; i++) {
    const b = k[i]!;
    if (!isLowerOrDigit(b) && ![0x2e, 0x5f, 0x2d].includes(b)) return false;
  }
  return true;
}

function isUpper(b: number): boolean {
  return b >= 0x41 && b <= 0x5a;
}

function isDigit(b: number): boolean {
  return b >= 0x30 && b <= 0x39;
}

function isLowerOrDigit(b: number): boolean {
  return (b >= 0x61 && b <= 0x7a) || isDigit(b);
}

describe("docmodel keys", () => {
  test("every_short_key_matches_the_pattern", () => {
    const empty = new Uint8Array();
    expect(isTeamKey(empty)).toBe(teamOracle(empty));
    expect(isPersonalKey(empty)).toBe(personalOracle(empty));
    for (let a = 0; a <= 0xff; a++) {
      const single = Uint8Array.of(a);
      expect(isTeamKey(single)).toBe(teamOracle(single));
      expect(isPersonalKey(single)).toBe(personalOracle(single));
      for (let b = 0; b <= 0xff; b++) {
        const key = Uint8Array.of(a, b);
        expect(isTeamKey(key)).toBe(teamOracle(key));
        expect(isPersonalKey(key)).toBe(personalOracle(key));
      }
    }
  });

  test("every_key_class_at_every_position", () => {
    const byteClasses = classes();
    for (let len = 0; len <= MAX_PERSONAL_KEY + 1; len++) {
      for (let at = 0; at < len; at++) {
        for (const { name, bytes } of byteClasses) {
          for (const b of bytes) {
            const team = new Uint8Array(len).fill(0x41);
            const personal = new Uint8Array(len).fill(0x61);
            if (personal.length > 0) personal[0] = 0x7e;
            team[at] = b;
            personal[at] = b;
            expect(isTeamKey(team), `team ${name} ${Array.from(team)}`).toBe(teamOracle(team));
            expect(isPersonalKey(personal), `personal ${name} ${Array.from(personal)}`).toBe(personalOracle(personal));
          }
        }
      }
    }
  });

  test("the_length_bounds_are_exact", () => {
    expect(isTeamKey("A")).toBe(false);
    expect(isTeamKey("AB")).toBe(true);
    expect(isTeamKey(new Uint8Array(MAX_TEAM_KEY).fill(0x41))).toBe(true);
    expect(isTeamKey(new Uint8Array(MAX_TEAM_KEY + 1).fill(0x41))).toBe(false);
    expect(isPersonalKey("~")).toBe(false);
    expect(isPersonalKey("~a")).toBe(true);
    const long = new Uint8Array(MAX_PERSONAL_KEY).fill(0x61);
    long[0] = 0x7e;
    expect(isPersonalKey(long)).toBe(true);
    const longer = new Uint8Array(MAX_PERSONAL_KEY + 1).fill(0x61);
    longer[0] = 0x7e;
    expect(isPersonalKey(longer)).toBe(false);
  });

  test("examples", () => {
    for (const ok of ["ENG", "Q4", "A1B2C3", "OPS"]) expect(isTeamKey(ok), ok).toBe(true);
    for (const bad of ["eng", "4Q", "EN-G", "E", "ENG/X", "ÉNG", ""]) expect(isTeamKey(bad), bad).toBe(false);
    for (const ok of ["~ana", "~ana.ruiz", "~0x", "~a-b_c.d"]) expect(isPersonalKey(ok), ok).toBe(true);
    for (const bad of ["ana", "~", "~.ana", "~Ana", "~ana/x", "~ana%2f", "~an a", "~-a"]) {
      expect(isPersonalKey(bad), bad).toBe(false);
    }
  });

  test("accepted_keys_are_one_plain_path_segment", () => {
    const unsafe = [0x2f, 0x3f, 0x23, 0x25, 0x20];
    for (let a = 0; a <= 0xff; a++) {
      for (let b = 0; b <= 0xff; b++) {
        const keys = [Uint8Array.of(a, b), Uint8Array.of(0x7e, a, b), Uint8Array.of(0x41, a, b)];
        for (const key of keys) {
          if (isTeamKey(key) || isPersonalKey(key)) {
            expect(key.some((byte) => unsafe.includes(byte)), `${Array.from(key)}`).toBe(false);
          }
        }
      }
    }
  });
});
