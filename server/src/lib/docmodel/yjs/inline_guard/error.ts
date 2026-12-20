// The refusal of `checkUnreadInline`: which edited blocks lost which placeholders, with a code and a hint.
import type { JsonObject } from "../../json.ts";
import { MD_UNKNOWN } from "../../render/marker.ts";

/**
 * One block refused by `checkUnreadInline`: its id as the agent sees it, and placeholders removed by the write.
 * `ambiguous` is true when an edit touches invisible content without saying where that content stays.
 */
export class UnreadBlock {
  constructor(
    public blockId: string,
    public placeholders: string[],
    public ambiguous: boolean,
  ) {}

  clone(): UnreadBlock {
    return new UnreadBlock(this.blockId, [...this.placeholders], this.ambiguous);
  }

  /** Rust's derived `PartialEq`. */
  eq(other: UnreadBlock): boolean {
    return (
      this.blockId === other.blockId &&
      this.ambiguous === other.ambiguous &&
      this.placeholders.length === other.placeholders.length &&
      this.placeholders.every((p, i) => p === other.placeholders[i])
    );
  }

  toJSON(): JsonObject {
    return { block_id: this.blockId, placeholders: [...this.placeholders], ambiguous: this.ambiguous };
  }
}

/** A whole-page write that removed the placeholder of inline content the server cannot read from an edited block. */
export class UnreadInline extends Error {
  constructor(public blocks: UnreadBlock[]) {
    super("");
    this.name = "UnreadInline";
    this.message = this.toString();
  }

  /** The error code REST and MCP report (the same as block ops use for unread content). */
  code(): "unread_content" {
    return "unread_content";
  }

  blockIds(): string[] {
    return this.blocks.map((b) => b.blockId);
  }

  /** A one-line way out, for REST/MCP error hints. */
  hint(): string {
    const shown = this.blocks.flatMap((b) => b.placeholders).map((p) => `\`${p}\``);
    const ids = this.blockIds().join(", ");
    const out: string[] = [];
    if (shown.length > 0) {
      out.push(`keep the placeholder (${dedup(shown).join(" / ")}) where the content should stay`);
    }
    if (this.blocks.some((b) => b.ambiguous)) {
      out.push(`send markdown or HTML with \`${MD_UNKNOWN}\` where the content should stay`);
    }
    return `${out.join("; ")}, or use block ops on ${ids} (\`replace_text\`, or \`delete\` of the whole block)`;
  }

  /** Rust `Display`. */
  override toString(): string {
    const each = this.blocks.map((b) => `block \`${b.blockId}\` (${what(b)})`);
    return `the write would lose track of content this version cannot show: ${each.join("; ")}`;
  }

  clone(): UnreadInline {
    return new UnreadInline(this.blocks.map((b) => b.clone()));
  }

  /** Rust's derived `PartialEq`. */
  eq(other: UnreadInline): boolean {
    return this.blocks.length === other.blocks.length && this.blocks.every((b, i) => b.eq(other.blocks[i] as UnreadBlock));
  }

  toJSON(): JsonObject {
    return { blocks: this.blocks.map((b) => b.toJSON()) };
  }
}

function what(b: UnreadBlock): string {
  const parts: string[] = [];
  if (b.placeholders.length > 0) parts.push(`removed: ${b.placeholders.join(", ")}`);
  if (b.ambiguous) parts.push("edited right next to content this version cannot show");
  return parts.join("; ");
}

/** `v` without repeats, first occurrences in order. */
export function dedup(v: string[]): string[] {
  const seen = new Set<string>();
  return v.filter((x) => {
    if (seen.has(x)) return false;
    seen.add(x);
    return true;
  });
}
