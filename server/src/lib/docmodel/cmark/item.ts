// `Item` and `ItemBody` from pulldown-cmark 0.13.6 (MIT), shared by firstpass.ts and parse.ts.
// `ItemBody` values are immutable. Replace `item.body` rather than mutating its fields.
// `List` and `DefinitionList` flags mirror Rust `Cell` values; each body belongs to one node and can be updated.
// `Item` behaves like a copyable value. If a tree item may change before its copy is read, copy it here too
// with `{ ...item }`.
import type { BlockQuoteKind, HeadingLevel, MetadataBlockKind } from "./lib.ts";

/** Indices into the parser's allocations (`CowIndex`, `LinkIndex`, `HeadingIndex`, `AlignmentIndex`). */
export type CowIndex = number;
export type LinkIndex = number;
export type HeadingIndex = number;
export type AlignmentIndex = number;

export type ItemBody =
  // Possible inline items, resolved in the second pass.
  | { t: "MaybeEmphasis"; repeats: number; canOpen: boolean; canClose: boolean }
  | { t: "MaybeMath"; canOpen: boolean; canClose: boolean; braceContext: number }
  | { t: "MaybeSmartQuote"; quote: number; canOpen: boolean; canClose: boolean }
  /** Number of backticks, preceded by backslash. */
  | { t: "MaybeCode"; backticks: number; backslash: boolean }
  | { t: "MaybeHtml" }
  | { t: "MaybeLinkOpen" }
  /** Whether the preceding section could be a reference. */
  | { t: "MaybeLinkClose"; couldBeRef: boolean }
  | { t: "MaybeImage" }
  // Inline items after resolution.
  | { t: "Emphasis" }
  | { t: "Strong" }
  | { t: "Strikethrough" }
  | { t: "Superscript" }
  | { t: "Subscript" }
  /** `Math(CowIndex, bool)`: true for display math. */
  | { t: "Math"; cow: CowIndex; display: boolean }
  | { t: "Code"; cow: CowIndex }
  | { t: "Link"; link: LinkIndex }
  | { t: "Image"; link: LinkIndex }
  | { t: "FootnoteReference"; cow: CowIndex }
  | { t: "TaskListMarker"; checked: boolean }
  | { t: "InlineHtml" }
  | { t: "OwnedInlineHtml"; cow: CowIndex }
  | { t: "SynthesizeText"; cow: CowIndex }
  /** `SynthesizeChar(char)`: one code point as a string. */
  | { t: "SynthesizeChar"; ch: string }
  | { t: "Html" }
  | { t: "Text"; backslashEscaped: boolean }
  | { t: "SoftBreak" }
  /** `HardBreak(bool)`: true = is backslash. */
  | { t: "HardBreak"; backslash: boolean }
  /** Dummy node at the top of the tree (`Default`). */
  | { t: "Root" }
  // Block items.
  | { t: "Paragraph" }
  | { t: "TightParagraph" }
  | { t: "Rule" }
  | { t: "Heading"; level: HeadingLevel; heading: HeadingIndex | undefined }
  | { t: "FencedCodeBlock"; cow: CowIndex }
  | { t: "IndentCodeBlock" }
  | { t: "HtmlBlock" }
  | { t: "BlockQuote"; kind: BlockQuoteKind | undefined }
  /**
   * `List(Cell<ListFlags>, list character byte, start index)`. `flags` is the Rust `Cell`: every list node owns
   * its body object and the flags change in place.
   */
  | { t: "List"; flags: number; listChar: number; start: number }
  /** `ListItem(indent level)`. */
  | { t: "ListItem"; indent: number }
  | { t: "FootnoteDefinition"; cow: CowIndex }
  | { t: "MetadataBlock"; kind: MetadataBlockKind }
  // Definition lists.
  /** `DefinitionList(Cell<ListFlags>)`, flags changed in place as for `List`. */
  | { t: "DefinitionList"; flags: number }
  | { t: "MaybeDefinitionListTitle" }
  | { t: "DefinitionListTitle" }
  | { t: "DefinitionListDefinition"; indent: number }
  // Tables.
  | { t: "Table"; alignment: AlignmentIndex }
  | { t: "TableHead" }
  | { t: "TableRow" }
  | { t: "TableCell" };

/** `ListFlags` bits (`bitflags` in parse.rs): is_tight and "the last line was empty". */
export const ListFlags = {
  IS_TIGHT: 1,
  LAST_LINE_EMPTY: 1 << 1,
} as const;

/** Shared instances of the fieldless variants (`IB.Paragraph`), safe because bodies are never mutated. */
export const IB = {
  MaybeHtml: { t: "MaybeHtml" },
  MaybeLinkOpen: { t: "MaybeLinkOpen" },
  MaybeImage: { t: "MaybeImage" },
  Emphasis: { t: "Emphasis" },
  Strong: { t: "Strong" },
  Strikethrough: { t: "Strikethrough" },
  Superscript: { t: "Superscript" },
  Subscript: { t: "Subscript" },
  InlineHtml: { t: "InlineHtml" },
  Html: { t: "Html" },
  SoftBreak: { t: "SoftBreak" },
  Root: { t: "Root" },
  Paragraph: { t: "Paragraph" },
  TightParagraph: { t: "TightParagraph" },
  Rule: { t: "Rule" },
  IndentCodeBlock: { t: "IndentCodeBlock" },
  HtmlBlock: { t: "HtmlBlock" },
  MaybeDefinitionListTitle: { t: "MaybeDefinitionListTitle" },
  DefinitionListTitle: { t: "DefinitionListTitle" },
  TableHead: { t: "TableHead" },
  TableRow: { t: "TableRow" },
  TableCell: { t: "TableCell" },
} as const satisfies Record<string, ItemBody>;

export interface Item {
  start: number;
  end: number;
  body: ItemBody;
}

/** `Item::default()`. */
export function defaultItem(): Item {
  return { start: 0, end: 0, body: IB.Root };
}

/** `ItemBody::is_maybe_inline`. */
export function isMaybeInline(b: ItemBody): boolean {
  switch (b.t) {
    case "MaybeEmphasis":
    case "MaybeMath":
    case "MaybeSmartQuote":
    case "MaybeCode":
    case "MaybeHtml":
    case "MaybeLinkOpen":
    case "MaybeLinkClose":
    case "MaybeImage":
      return true;
    default:
      return false;
  }
}

/** `ItemBody::is_inline`. */
export function isInline(b: ItemBody): boolean {
  switch (b.t) {
    case "MaybeEmphasis":
    case "MaybeMath":
    case "MaybeSmartQuote":
    case "MaybeCode":
    case "MaybeHtml":
    case "MaybeLinkOpen":
    case "MaybeLinkClose":
    case "MaybeImage":
    case "Emphasis":
    case "Strong":
    case "Strikethrough":
    case "Math":
    case "Code":
    case "Link":
    case "Image":
    case "FootnoteReference":
    case "TaskListMarker":
    case "InlineHtml":
    case "OwnedInlineHtml":
    case "SynthesizeText":
    case "SynthesizeChar":
    case "Html":
    case "Text":
    case "SoftBreak":
    case "HardBreak":
      return true;
    default:
      return false;
  }
}

// Shared bodies are immutable, so equal bodies can reuse one small id instead of allocating an object per item.
// Bodies with item-specific data, such as links, headings, lists, and code spans, are not shared.

/** id → shared body (id 0 means "not shared"). */
const BODY_TABLE: ItemBody[] = [{ t: "Root" }];
const BODY_ID = new Map<ItemBody, number>();
/** Ids fit a `Uint16Array`. */
const MAX_SHARED = 0xffff;

/** Registers `b` as a shared body (it must never be changed) and returns it. */
export function shared<B extends ItemBody>(b: B): B {
  if (!BODY_ID.has(b) && BODY_TABLE.length < MAX_SHARED) {
    BODY_ID.set(b, BODY_TABLE.length);
    BODY_TABLE.push(b);
  }
  return b;
}

/** The id of a shared body, 0 for any other. */
export function sharedId(b: ItemBody): number {
  return BODY_ID.get(b) ?? 0;
}

/** The shared body of an id (> 0). */
export function sharedBody(id: number): ItemBody {
  return BODY_TABLE[id] as ItemBody;
}

for (const b of Object.values(IB)) shared(b);

/** `ItemBody::Text { backslash_escaped: false }` and `… true }`. */
export const TEXT: ItemBody = shared({ t: "Text", backslashEscaped: false });
export const TEXT_ESCAPED: ItemBody = shared({ t: "Text", backslashEscaped: true });

const MAYBE_EMPHASIS: (ItemBody | undefined)[] = [];
const MAYBE_CODE: (ItemBody | undefined)[] = [];
const MAYBE_MATH: (ItemBody | undefined)[] = [];
const LIST_ITEM: (ItemBody | undefined)[] = [];
const INTERNED = 64;

/** `ItemBody::MaybeEmphasis(repeats, can_open, can_close)`. */
export function maybeEmphasis(repeats: number, canOpen: boolean, canClose: boolean): ItemBody {
  if (repeats >= INTERNED) return { t: "MaybeEmphasis", repeats, canOpen, canClose };
  const k = repeats * 4 + (canOpen ? 2 : 0) + (canClose ? 1 : 0);
  let b = MAYBE_EMPHASIS[k];
  if (b === undefined) {
    b = shared({ t: "MaybeEmphasis", repeats, canOpen, canClose });
    MAYBE_EMPHASIS[k] = b;
  }
  return b;
}

/** `ItemBody::MaybeCode(backticks, backslash)`. */
export function maybeCode(backticks: number, backslash: boolean): ItemBody {
  if (backticks >= INTERNED) return { t: "MaybeCode", backticks, backslash };
  const k = backticks * 2 + (backslash ? 1 : 0);
  let b = MAYBE_CODE[k];
  if (b === undefined) {
    b = shared({ t: "MaybeCode", backticks, backslash });
    MAYBE_CODE[k] = b;
  }
  return b;
}

/** `ItemBody::MaybeMath(can_open, can_close, brace_context)` (`brace_context` is a `u8`). */
export function maybeMath(canOpen: boolean, canClose: boolean, braceContext: number): ItemBody {
  const k = braceContext * 4 + (canOpen ? 2 : 0) + (canClose ? 1 : 0);
  let b = MAYBE_MATH[k];
  if (b === undefined) {
    b = shared({ t: "MaybeMath", canOpen, canClose, braceContext });
    MAYBE_MATH[k] = b;
  }
  return b;
}

/** `ItemBody::ListItem(indent)`. */
export function listItemBody(indent: number): ItemBody {
  if (indent >= INTERNED) return { t: "ListItem", indent };
  let b = LIST_ITEM[indent];
  if (b === undefined) {
    b = shared({ t: "ListItem", indent });
    LIST_ITEM[indent] = b;
  }
  return b;
}

const TASK_DONE: ItemBody = shared({ t: "TaskListMarker", checked: true });
const TASK_OPEN: ItemBody = shared({ t: "TaskListMarker", checked: false });

/** `ItemBody::TaskListMarker(checked)`. */
export function taskMarkerBody(checked: boolean): ItemBody {
  return checked ? TASK_DONE : TASK_OPEN;
}
