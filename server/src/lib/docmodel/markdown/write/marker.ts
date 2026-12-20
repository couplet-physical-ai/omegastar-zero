// Render markers are HTML comments. An inline comment cannot open a line because that starts an HTML block.
// Put a carrier before the comment, or append it to the preceding line.
import { MD_UNKNOWN, isInline, mdBlock } from "../../render/marker.ts";

/** The lines of a block marker. */
export function block(kind: string): string[] | undefined {
  const line = mdBlock(kind);
  return line !== undefined ? [line] : undefined;
}

/** The markdown of an inline marker. */
export function inline(kind: string): string | undefined {
  return isInline(kind) ? MD_UNKNOWN : undefined;
}

/** Textblock lines whose first line opens with a comment (only a marker can: text escapes `<!`). */
export function opensComment(lines: readonly string[]): boolean {
  const first = lines[0];
  return first !== undefined && first.startsWith("<!--");
}

/** Joins each line that opens with a comment to the line before, the hard break written as `<br>` instead of `\`. */
export function joinBreaks(lines: string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const k = out.length - 1;
    if (k >= 0 && line.startsWith("<!--")) {
      let prev = out[k] as string;
      if (prev.endsWith("\\")) prev = prev.slice(0, -1);
      out[k] = `${prev}<br>${line}`;
    } else {
      out.push(line);
    }
  }
  return out;
}
