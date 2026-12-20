/**
 * A comment body: Markdown (a string, with `@[Name](person:<uuid>)` mentions) or a `ProseMirror` doc, validated
 * against the schema and then the comment subset, with its text and the people it names.
 */
import { OmzError, jsonText } from "../../../../core/index.ts";
import {
  type Doc,
  type Node,
  type People,
  SchemaError,
  fromMarkdown,
  mentionAddresses,
  normalizeMentions,
  toMarkdown,
  toText,
  validate,
} from "../../../../lib/docmodel/index.ts";
import type { Json } from "../../../../lib/docmodel/index.ts";
import { commentPeople } from "../mentions/index.ts";

/** Largest stored body JSON. */
export const MAX_BODY_BYTES = 64 * 1024;
const BLOCKS: readonly string[] = [
  "doc",
  "paragraph",
  "bulletList",
  "orderedList",
  "listItem",
  "blockquote",
  "codeBlock",
];
const INLINE: readonly string[] = ["text", "mention", "pageLink", "emoji", "hardBreak"];
const MARKS: readonly string[] = ["bold", "italic", "underline", "strike", "code", "link"];

export interface Body {
  json: Json;
  text: string;
  /** The people the body names by id, in order. */
  people: string[];
}

function read(sent: Json): [Doc, string | null] {
  if (typeof sent === "string") {
    return [fromMarkdown(sent), sent];
  }
  if (typeof sent === "object" && sent !== null && !Array.isArray(sent)) {
    try {
      return [validate(sent), null];
    } catch (error) {
      if (error instanceof SchemaError) {
        throw invalid(error);
      }
      throw error;
    }
  }
  throw OmzError.field("bad_request", "body", "Send Markdown text or a ProseMirror doc");
}

/** The addresses a body's id-less mentions and `mailto:` links name: what `parse` needs looked up in People. */
export function addresses(sent: Json): string[] {
  let doc: Doc;
  try {
    [doc] = read(sent);
  } catch {
    return [];
  }
  return mentionAddresses(doc);
}

/**
 * A body as sent: a Markdown string or a `ProseMirror` doc object.
 * Mentions keep only person ids: an address `people` maps becomes its id, and every address goes.
 */
export function parse(sent: Json, people: People): Body {
  const [sentDoc, sentMarkdown] = read(sent);
  const doc = normalizeMentions(sentDoc, people) ?? sentDoc;
  subset(doc.root(), "");
  const text = toText(doc);
  if (text.trim() === "") {
    throw OmzError.field("bad_request", "body", "A comment needs some text");
  }
  const json = doc.toJson() as Json;
  if (Buffer.byteLength(jsonText(json), "utf8") > MAX_BODY_BYTES) {
    throw content("a comment body is at most 64 KiB");
  }
  const named = commentPeople(sentMarkdown, doc);
  return { json, text, people: named };
}

/** A stored body as Markdown, mentions written `@[Name](person:<uuid>)`. */
export function markdown(stored: Json): string {
  let doc: Doc;
  try {
    doc = validate(stored);
  } catch {
    return "";
  }
  return toMarkdown(doc);
}

function invalid(error: SchemaError): OmzError {
  return content(`${error.message} at ${error.path}`);
}

function content(message: string): OmzError {
  return OmzError.domain(
    422,
    "docs_invalid_content",
    message,
    "Comments take paragraphs, lists, quotes and code with bold, italic, underline, strike, code and links; " +
      "put anything longer or richer on a page and link it.",
  );
}

function subset(node: Node, path: string): void {
  const at = path === "" ? "/" : path;
  if (!BLOCKS.includes(node.type) && !INLINE.includes(node.type)) {
    throw content(`\`${node.type}\` is not allowed in a comment at ${at}`);
  }
  const mark = (node.marks ?? []).find((m) => !MARKS.includes(m.type));
  if (mark !== undefined) {
    throw content(`the \`${mark.type}\` mark is not allowed in a comment at ${at}`);
  }
  (node.content ?? []).forEach((child, index) => {
    subset(child, `${path}/content/${index}`);
  });
}
