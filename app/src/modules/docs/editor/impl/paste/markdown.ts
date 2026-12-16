// Markdown → HTML our schema parses. GFM, raw HTML stays text (never parsed), GitHub alerts become panels.
// Loaded lazily (lazy.ts): marked and DOMPurify stay out of the editor chunk.
import { Lexer, Marked, Tokenizer, type Tokens } from "marked";
import { htmlTrim, linkAllowed } from "../../../schema/url";
import DOMPurify from "dompurify";

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const LINK_RULE = Lexer.rules.inline.gfm.link;

/** The destination as the person wrote it, after the reader trim (ASCII whitespace + U+00A0, as for pasted HTML).
 * marked trims every Unicode space off a bare one; other whitespace kept here makes the url rule refuse it. */
function written(t: Tokens.Link | Tokens.Image): string {
  const raw = LINK_RULE.exec(t.raw)?.[2] ?? "";
  return raw.startsWith("<") || htmlTrim(raw) === raw.trim() ? htmlTrim(t.href) : raw;
}
/** Escaped for the attribute, never re-encoded: entity references decode, as CommonMark says. */
const destination = (s: string) => s.replace(/&(?!#\d{1,7};|#[xX][\da-fA-F]{1,6};|\w+;)/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const titleAttr = (t: string | null | undefined) => (t ? ` title="${escape(t)}"` : "");

const ALERTS: Record<string, string> = { NOTE: "note", TIP: "tip", IMPORTANT: "info", WARNING: "warning", CAUTION: "error" };

const WORDISH = /[\p{L}\p{N}.]/u;
const GLUED_AFTER = /^(?:[\p{L}\p{N}]|\.[\p{L}\p{N}])/u;

/** `_` emphasis glued to a word or a file extension (`__init__.py`, `x.__dict__`) stays literal underscores. */
function emStrong(this: Tokenizer, src: string, masked: string, prev = ""): Tokens.Em | Tokens.Strong | Tokens.Text | undefined | false {
  if (src[0] !== "_") return false;
  const t = Tokenizer.prototype.emStrong.call(this, src, masked, prev);
  if (!t || (!WORDISH.test(prev) && !GLUED_AFTER.test(src.slice(t.raw.length)))) return t;
  const run = /^_+/.exec(src)![0];
  return { type: "text", raw: run, text: run };
}

const md = new Marked({
  gfm: true,
  breaks: false,
  // marked types emStrong as em/strong only; its inline lexer takes any token, a literal text run included.
  tokenizer: { emStrong: emStrong as Tokenizer["emStrong"] },
  renderer: {
    html: (t: Tokens.HTML | Tokens.Tag) => escape(t.text),
    code(t: Tokens.Code) {
      const lang = (t.lang ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
      if (lang === "mermaid") return `<div data-type="diagram"><pre>${escape(t.text)}</pre></div>`;
      const attr = lang ? ` data-language="${escape(lang)}"` : "";
      return `<pre${attr}><code>${escape(t.text)}</code></pre>`;
    },
    // marked percent-encodes destinations (encodeURI), which breaks an IDN host; links store what was written
    // (url-cases.json `stored` rows, the same as pasted HTML and typed links).
    // A refused destination is decided here: DOMPurify would trim the whitespace that makes it refused.
    link(t: Tokens.Link) {
      const text = t.autolink ? escape(t.text) : this.parser.parseInline(t.tokens);
      const href = t.autolink ? t.href : written(t);
      return linkAllowed(href) ? `<a href="${t.autolink ? escape(href) : destination(href)}"${titleAttr(t.title)}>${text}</a>` : text;
    },
    image(t: Tokens.Image) {
      const alt = t.tokens ? this.parser.parseInline(t.tokens, this.parser.textRenderer) : t.text;
      const src = written(t);
      return `<img src="${src === src.trim() ? destination(src) : ""}" alt="${escape(alt)}"${titleAttr(t.title)}>`;
    },
    blockquote(t: Tokens.Blockquote) {
      const m = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*\n?/i.exec(t.text);
      if (!m) return false;
      const body = this.parser.parse(new Marked({ gfm: true }).lexer(t.text.slice(m[0].length)));
      return `<div data-type="panel" data-kind="${ALERTS[m[1]!.toUpperCase()]}">${body || "<p></p>"}</div>`;
    },
  },
});

export function markdownToHtml(text: string): string {
  return md.parse(text, { async: false }) as string;
}

/** Markdown → sanitized HTML, ready for cleanPastedHtml / insertContent. */
export function markdownToSafeHtml(text: string): string {
  return DOMPurify.sanitize(markdownToHtml(text));
}
