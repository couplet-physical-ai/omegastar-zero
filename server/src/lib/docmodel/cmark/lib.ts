// pulldown-cmark 0.13.6 (MIT), ported to TypeScript: the public types of lib.rs. Strings (`CowStr`) are JS strings;
// every offset (`Range`) is a UTF-8 byte offset into the input, exactly as in Rust.
// Owned by the orchestrator; the parse port adds `Parser` in parse.ts and re-exports it from mod.ts.

/** `std::ops::Range<usize>` of UTF-8 byte offsets. */
export interface Range {
  start: number;
  end: number;
}

export type CodeBlockKind = { kind: "Indented" } | { kind: "Fenced"; info: string };

export type BlockQuoteKind = "Note" | "Tip" | "Important" | "Warning" | "Caution";

export type MetadataBlockKind = "YamlStyle" | "PlusesStyle";

/** `HeadingLevel` as its number (H1 = 1 … H6 = 6). */
export type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

export type Alignment = "None" | "Left" | "Center" | "Right";

export type LinkType =
  | { kind: "Inline" }
  | { kind: "Reference" }
  | { kind: "ReferenceUnknown" }
  | { kind: "Collapsed" }
  | { kind: "CollapsedUnknown" }
  | { kind: "Shortcut" }
  | { kind: "ShortcutUnknown" }
  | { kind: "Autolink" }
  | { kind: "Email" }
  | { kind: "WikiLink"; hasPothole: boolean };

/** Shared fieldless `LinkType` values (`LinkType.Email.kind === "Email"`). */
export const LinkType = {
  Inline: { kind: "Inline" },
  Reference: { kind: "Reference" },
  ReferenceUnknown: { kind: "ReferenceUnknown" },
  Collapsed: { kind: "Collapsed" },
  CollapsedUnknown: { kind: "CollapsedUnknown" },
  Shortcut: { kind: "Shortcut" },
  ShortcutUnknown: { kind: "ShortcutUnknown" },
  Autolink: { kind: "Autolink" },
  Email: { kind: "Email" },
} as const satisfies Record<string, LinkType>;

export type Tag =
  | { kind: "Paragraph" }
  | {
      kind: "Heading";
      level: HeadingLevel;
      id: string | undefined;
      classes: string[];
      attrs: [string, string | undefined][];
    }
  | { kind: "BlockQuote"; quoteKind: BlockQuoteKind | undefined }
  | { kind: "CodeBlock"; codeKind: CodeBlockKind }
  | { kind: "HtmlBlock" }
  /** `List(Option<u64>)`: the start number of an ordered list, `undefined` for a bullet list. */
  | { kind: "List"; start: number | undefined }
  | { kind: "Item" }
  | { kind: "FootnoteDefinition"; label: string }
  | { kind: "DefinitionList" }
  | { kind: "DefinitionListTitle" }
  | { kind: "DefinitionListDefinition" }
  | { kind: "Table"; alignments: Alignment[] }
  | { kind: "TableHead" }
  | { kind: "TableRow" }
  | { kind: "TableCell" }
  | { kind: "Emphasis" }
  | { kind: "Strong" }
  | { kind: "Strikethrough" }
  | { kind: "Superscript" }
  | { kind: "Subscript" }
  | { kind: "Link"; linkType: LinkType; destUrl: string; title: string; id: string }
  | { kind: "Image"; linkType: LinkType; destUrl: string; title: string; id: string }
  | { kind: "MetadataBlock"; metaKind: MetadataBlockKind };

export type TagEnd =
  | { kind: "Paragraph" }
  | { kind: "Heading"; level: HeadingLevel }
  | { kind: "BlockQuote"; quoteKind: BlockQuoteKind | undefined }
  | { kind: "CodeBlock" }
  | { kind: "HtmlBlock" }
  /** `List(bool)`: true for an ordered list. */
  | { kind: "List"; ordered: boolean }
  | { kind: "Item" }
  | { kind: "FootnoteDefinition" }
  | { kind: "DefinitionList" }
  | { kind: "DefinitionListTitle" }
  | { kind: "DefinitionListDefinition" }
  | { kind: "Table" }
  | { kind: "TableHead" }
  | { kind: "TableRow" }
  | { kind: "TableCell" }
  | { kind: "Emphasis" }
  | { kind: "Strong" }
  | { kind: "Strikethrough" }
  | { kind: "Superscript" }
  | { kind: "Subscript" }
  | { kind: "Link" }
  | { kind: "Image" }
  | { kind: "MetadataBlock"; metaKind: MetadataBlockKind };

/** `Tag::to_end`. */
export function tagToEnd(tag: Tag): TagEnd {
  switch (tag.kind) {
    case "Heading":
      return { kind: "Heading", level: tag.level };
    case "BlockQuote":
      return { kind: "BlockQuote", quoteKind: tag.quoteKind };
    case "CodeBlock":
      return { kind: "CodeBlock" };
    case "List":
      return { kind: "List", ordered: tag.start !== undefined };
    case "FootnoteDefinition":
      return { kind: "FootnoteDefinition" };
    case "Table":
      return { kind: "Table" };
    case "Link":
      return { kind: "Link" };
    case "Image":
      return { kind: "Image" };
    case "MetadataBlock":
      return { kind: "MetadataBlock", metaKind: tag.metaKind };
    default:
      return { kind: tag.kind };
  }
}

export type Event =
  | { kind: "Start"; tag: Tag }
  | { kind: "End"; tag: TagEnd }
  | { kind: "Text"; text: string }
  | { kind: "Code"; text: string }
  | { kind: "InlineMath"; text: string }
  | { kind: "DisplayMath"; text: string }
  | { kind: "Html"; text: string }
  | { kind: "InlineHtml"; text: string }
  | { kind: "FootnoteReference"; label: string }
  | { kind: "SoftBreak" }
  | { kind: "HardBreak" }
  | { kind: "Rule" }
  | { kind: "TaskListMarker"; checked: boolean };

/** `Options` bitflags, same bit values as Rust. Combine with `|`, test with `has(opts, flag)`. */
export const Options = {
  empty: 0,
  ENABLE_TABLES: 1 << 1,
  ENABLE_FOOTNOTES: 1 << 2,
  ENABLE_STRIKETHROUGH: 1 << 3,
  ENABLE_TASKLISTS: 1 << 4,
  ENABLE_SMART_PUNCTUATION: 1 << 5,
  ENABLE_HEADING_ATTRIBUTES: 1 << 6,
  ENABLE_YAML_STYLE_METADATA_BLOCKS: 1 << 7,
  ENABLE_PLUSES_DELIMITED_METADATA_BLOCKS: 1 << 8,
  ENABLE_OLD_FOOTNOTES: (1 << 9) | (1 << 2),
  ENABLE_MATH: 1 << 10,
  ENABLE_GFM: 1 << 11,
  ENABLE_DEFINITION_LIST: 1 << 12,
  ENABLE_SUPERSCRIPT: 1 << 13,
  ENABLE_SUBSCRIPT: 1 << 14,
  ENABLE_WIKILINKS: 1 << 15,
} as const;

/** `Options::contains`: every bit of `flag` is set. */
export function has(options: number, flag: number): boolean {
  return (options & flag) === flag;
}

/** `Options::has_gfm_footnotes`. */
export function hasGfmFootnotes(options: number): boolean {
  return has(options, Options.ENABLE_FOOTNOTES) && !has(options, Options.ENABLE_OLD_FOOTNOTES);
}
