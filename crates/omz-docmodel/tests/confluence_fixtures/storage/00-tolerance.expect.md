# 00-tolerance (parser robustness, not a content family)

Real storage bodies are XHTML fragments but not always clean XML. A converter must not fail on any of these:

- HTML entities undefined in XML (`&eacute;`, `&ndash;`, `&nbsp;`, `&micro;`, `&larr;`, `&rarr;`, `&copy;`,
  `&trade;`) → their characters; numeric refs (`&#169;`, `&#x2014;`) → characters; unknown `&zorblax;` → kept
  literally; a lone `&` (`R&D`) → literal `&`.
- `<br>` without a closing slash → `hardBreak` (void element), same as `<br/>`.
- CDATA containing `]]>` split across two CDATA sections → one `codeBlock` whose text is the concatenation
  (`... return "]]>" ; }`).
- Entities inside attribute values (`&amp;`, `&quot;`, `&nbsp;`) decoded; the `title` attribute of `a` dropped.
- A `span` left unclosed inside a `p` → closed at the `</p>` (text kept, colour mark applied to the rest of the
  paragraph or dropped).
- HTML comments → dropped.
- Uppercase/mixed-case HTML tags (`STRONG`, `Em`) → same as lowercase (`bold`, `italic`).
- Anything the parser still cannot read → keep what was parsed, add an `invalid` note, never panic.
