export interface HighlightPart {
  text: string;
  match: boolean;
}

const escapePattern = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function highlightParts(source: string, query: string): HighlightPart[] {
  const text = source.replace(/<\/?b>/gi, "");
  const terms = [...new Set(query.trim().split(/\s+/).filter(Boolean))].toSorted((a, b) => b.length - a.length);
  if (!terms.length) return [{ text, match: false }];
  const pattern = new RegExp(`(${terms.map(escapePattern).join("|")})`, "ig");
  const parts: HighlightPart[] = [];
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? cursor;
    if (index > cursor) parts.push({ text: text.slice(cursor, index), match: false });
    parts.push({ text: match[0], match: true });
    cursor = index + match[0].length;
  }
  if (cursor < text.length || !parts.length) parts.push({ text: text.slice(cursor), match: false });
  return parts;
}
