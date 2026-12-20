// KEEP(H3 security): no maintained markdown library stays inside the markdown_budget time bounds.
// micromark takes 21 s and 6.9 GB on 1 MB of list items; this port takes under 1 s.
// Evidence: /data/omz/v03/libs/REPORT.md section 1 and tests/markdown_budget.test.ts.
// pulldown-cmark 0.13.6 (MIT), ported to TypeScript: the crate's public API (lib.rs re-exports).
export * from "./lib.ts";
export {
  BrokenLink,
  type BrokenLinkCallback,
  DefaultBrokenLinkCallback,
  OffsetIter,
  Parser,
  RefDefs,
} from "./parse.ts";
export type { CowStr, InlineStr } from "./strings.ts";
