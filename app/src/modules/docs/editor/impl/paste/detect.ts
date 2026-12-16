// Cheap, synchronous markdown sniffing for paste (the parser itself loads lazily).
const BLOCK = /^(?:[ \t]{0,3}(?:[-*+][ \t]+\S|\d{1,9}[.)][ \t]+\S|#{1,6}[ \t]+\S|>[ \t]?\S|```|~~~)|[ \t]*\|.*\|[ \t]*$)/m;
// Underscores never count: `__init__.py` and `my _private_ value` are everyday plain text.
const INLINE = /(\*\*\S(?:[^*\n]*\S)?\*\*|~~\S(?:[^~\n]*\S)?~~|`[^`\n]+`|\[[^\]\n]+\]\(\S+?\)|(?:^|\s)\*\S(?:[^*\n]*\S)?\*(?=\s|$|[.,;:!?]))/;

/** True when pasted plain text reads as markdown (lists, headings, code, `**`…). */
export function looksLikeMarkdown(text: string): boolean {
  return BLOCK.test(text) || INLINE.test(text);
}
