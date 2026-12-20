// Normalize volatile values in both golden and actual output before comparing.
//
// OpenAPI and MCP normalize a whole JSON string equal to the server's version as "<version>".
// No other value is normalized. Any other version-like value in an answer is a difference.
// See golden/NORMALIZE.md.
// CLI uses the seven rules below, in order, from golden/cli/README.md under "Normalization".

export interface NormalizeContext {
  /** Versions that become <version>: 0.2.5 and the version of the binary or server under test. */
  versions: string[];
  /** The case's scratch paths, in order: [[<scratch>/config, "<config>"], [<scratch>/home, "<home>"]]. */
  paths: [string, string][];
  /** needs: "server" cases: exact values and their placeholders, in order (API key, server.toml path, data_dir, URL, fingerprint). */
  server: [string, string][];
  /** live-call-- cases: facts about the server's environment. */
  liveCall?: { database?: string };
  /** Cases that use fixtures (golden/cli/fixtures.json): each captured value and its `<fixture:NAME>`, the longest first. */
  fixtures?: [string, string][];
}

export function emptyContext(): NormalizeContext {
  return { versions: [], paths: [], server: [] };
}

export interface Rule {
  name: string;
  description: string;
  apply(text: string, ctx: NormalizeContext): string;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const UUID = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;
const TIMESTAMP = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g;
const IPV4 = /(?<![0-9.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![0-9]|\.[0-9])/g;
const PG_VERSION = /PostgreSQL [0-9][0-9.]*/g;

/** A fingerprint as lowercase hex and as colon-separated pairs in both cases. */
export function fingerprintForms(hex: string): string[] {
  const lower = hex.replaceAll(":", "").toLowerCase();
  const pairs = lower.match(/../g) ?? [];
  return [lower, pairs.join(":").toUpperCase(), pairs.join(":")];
}

function keptAddress(a: number, b: number, c: number): boolean {
  if (a === 127 || a === 0) return true;
  if (a === 192 && b === 0 && c === 2) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  return a === 203 && b === 0 && c === 113;
}

export const RULES: Rule[] = [
  {
    name: "paths",
    description: "The case's scratch paths: <scratch>/config → <config>, <scratch>/home → <home>.",
    apply(text, ctx) {
      for (const [path, placeholder] of ctx.paths) if (path.length > 1) text = text.replaceAll(path, placeholder);
      return text;
    },
  },
  {
    name: "server",
    description:
      'needs:"server" cases: API key → <api_key>, server.toml path → <server_config>,\n               data_dir → <server_data>, base URL → <url>, fingerprint (hex, AB:CD:…) → <fingerprint>.',
    apply(text, ctx) {
      for (const [value, placeholder] of ctx.server) if (value.length > 0) text = text.replaceAll(value, placeholder);
      return text;
    },
  },
  {
    name: "live-call",
    description:
      "live-call-- cases: the database name (whole word) → <database>; PostgreSQL <n.n> →\n               PostgreSQL <pg_version>; IPv4 except 127.*, 0.* and the documentation ranges → <ip>.",
    apply(text, ctx) {
      if (!ctx.liveCall) return text;
      const db = ctx.liveCall.database;
      if (db !== undefined && db !== "") text = text.replace(new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(db)}(?![A-Za-z0-9_])`, "g"), "<database>");
      text = text.replace(PG_VERSION, "PostgreSQL <pg_version>");
      return text.replace(IPV4, (all, a: string, b: string, c: string) => (keptAddress(Number(a), Number(b), Number(c)) ? all : "<ip>"));
    },
  },
  {
    name: "fixtures",
    description: "Cases that use fixtures (golden/cli/fixtures.json): each value a fixture captured → <fixture:NAME>.",
    apply(text, ctx) {
      for (const [value, placeholder] of ctx.fixtures ?? []) if (value.length > 0) text = text.replaceAll(value, placeholder);
      return text;
    },
  },
  {
    name: "uuid",
    description: "UUIDs (8-4-4-4-12 hex) → <uuid>.",
    apply: (text) => text.replace(UUID, "<uuid>"),
  },
  {
    name: "timestamp",
    description: "RFC 3339 timestamps (YYYY-MM-DD[T ]HH:MM:SS[.fraction][Z|±HH[:]MM]) → <timestamp>.",
    apply: (text) => text.replace(TIMESTAMP, "<timestamp>"),
  },
  {
    name: "version",
    description: "The CLI version (0.2.5, and the tested binary's own), not part of a longer version (a digit, or a dot and a digit, around it) → <version>; a sentence-ending dot after it is fine.",
    apply(text, ctx) {
      for (const v of [...new Set(ctx.versions)].filter((x) => x.length > 0 && x !== "<version>").toSorted((a, b) => b.length - a.length)) {
        text = text.replace(new RegExp(`(?<![0-9])(?<![0-9]\\.)${escapeRegExp(v)}(?![0-9])(?!\\.[0-9])`, "g"), "<version>");
      }
      return text;
    },
  },
];

export function normalizeText(text: string, ctx: NormalizeContext, rules: Rule[] = RULES): string {
  let out = text;
  for (const rule of rules) out = rule.apply(out, ctx);
  return out;
}

/** NORMALIZE.md rule 1: a whole string equal to one of the versions becomes <version>. */
export function normalizeVersion(text: string, ctx: Pick<NormalizeContext, "versions">): string {
  return ctx.versions.includes(text) ? "<version>" : text;
}
