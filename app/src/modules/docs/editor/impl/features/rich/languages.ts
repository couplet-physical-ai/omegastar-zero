// Code languages: canonical ids (stored in codeBlock.language), the names people type, and the picker's search text.
import { languageLabel } from "../../../views/blocks";

/** Languages the picker offers (ids are stored; highlighting grammars load lazily per id). */
const LANGUAGE_IDS = (
  "bash c cpp csharp clojure cmake css dart diff dockerfile elixir erlang go graphql groovy haskell html ini java javascript json julia " +
  "kotlin latex lua makefile markdown matlab nginx nix objectivec ocaml perl php powershell protobuf python r ruby rust scala scss shell " +
  "sql swift toml typescript verilog vhdl x86asm xml yaml"
).split(" ");
export const CODE_LANGUAGES: readonly (readonly [id: string, label: string])[] = LANGUAGE_IDS.map((id) => [id, languageLabel(id)] as const);

const IDS = new Set(LANGUAGE_IDS);

/** Other names for a language (markdown fences, file extensions, Confluence macro names). */
export const LANGUAGE_ALIASES: Record<string, string> = {
  sh: "bash", zsh: "bash", console: "shell", shellsession: "shell", "c++": "cpp", cc: "cpp", hpp: "cpp", "c#": "csharp", cs: "csharp",
  clj: "clojure", docker: "dockerfile", ex: "elixir", exs: "elixir", erl: "erlang", golang: "go", gql: "graphql", hs: "haskell",
  htm: "html", xhtml: "html", svg: "xml", cfg: "ini", js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  jsonc: "json", jl: "julia", kt: "kotlin", kts: "kotlin", tex: "latex", make: "makefile", mk: "makefile", md: "markdown",
  objc: "objectivec", "objective-c": "objectivec", ml: "ocaml", pl: "perl", ps1: "powershell", ps: "powershell", pwsh: "powershell",
  proto: "protobuf", py: "python", py3: "python", rb: "ruby", rs: "rust", sc: "scala", psql: "sql", postgres: "sql",
  postgresql: "sql", mysql: "sql", ts: "typescript", tsx: "typescript", mts: "typescript", v: "verilog", sv: "verilog",
  systemverilog: "verilog", asm: "x86asm", nasm: "x86asm", yml: "yaml",
};

const PLAIN = new Set(["", "text", "txt", "plain", "plaintext", "none", "nohighlight"]);

/** The stored id for a language name: canonical when known, null for plain text, else the cleaned input. */
export function canonicalLanguage(raw: unknown): string | null {
  const v = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (PLAIN.has(v)) return null;
  if (IDS.has(v)) return v;
  if (Object.hasOwn(LANGUAGE_ALIASES, v)) return LANGUAGE_ALIASES[v]!;
  return /^[a-z0-9_+#.-]{1,32}$/.test(v) ? v : null;
}

/** Search text per language: label, id and every alias. */
export function languageTerms(id: string, label: string): string[] {
  const out = [label, id];
  for (const [alias, target] of Object.entries(LANGUAGE_ALIASES)) if (target === id) out.push(alias);
  return out;
}
