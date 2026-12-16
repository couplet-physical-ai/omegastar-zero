# 20-html-unknown-roadmap

- `html` macro → never executed or embedded: `codeBlock` language `html` with the CDATA source + `unmapped_macro`
  note `html` (scripts must not run in Omega Star).
- `iframe` macro with `ri:url` → `embed` if the host is allow-listed, else `linkCard` to the URL + `lossy` note.
- Unknown vendor macro without a body (`acme-burnup-chart`) → `note`-free fallback paragraph
  "[acme-burnup-chart macro — not migrated]" + `unmapped_macro` note `acme-burnup-chart` (parameters in the note
  detail by name only, no values).
- Unknown vendor macro with a rich body (`com.example.widget-calculator`) → body blocks kept in place +
  `unmapped_macro` note.
- `ac:macro` (pre-2012 macro element) → handled like `ac:structured-macro` with the same name.
- `unmigrated-wiki-markup` → `codeBlock` (plain) with the wiki markup + `unmapped_macro` note (or a best-effort
  wiki-markup parse — docs-model decides).
- `roadmap` (url-encoded JSON in `source`) → fallback paragraph "[Roadmap: <decoded title> — not migrated]" or a
  static `table` of lanes/bars decoded from `source` + `lossy` note `roadmap`.
- `space-details`, `create-from-template`, `loremipsum` → fallback paragraph + `unmapped_macro`.
- `quote` macro → `blockquote` with the body.
