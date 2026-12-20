// Test pages for the blocking-pool tests (`offload.test.ts`, `offload_pg_tests.test.ts`).

/** Markdown of about `bytes` bytes: headings, marked paragraphs, lists, a table and code every few sections. */
export function corpus(bytes: number, salt = ""): string {
  const parts: string[] = [];
  let size = 0;
  for (let i = 0; size < bytes; i++) {
    const s =
      `## Section ${i}${salt}\n\n` +
      `Lorem ipsum dolor sit amet, **bold ${i}** and *italic* words with a [link](https://example.org/${i}) ` +
      `and \`code ${i}\` that goes on for a while to fill a typical paragraph line.\n\n` +
      `- item one of ${i}\n- item two of ${i}\n  - nested ${i}\n\n` +
      (i % 7 === 0 ? `| a | b |\n|---|---|\n| ${i} | cell |\n\n` : "") +
      (i % 11 === 0 ? "```ts\nconst x = " + i + ";\n```\n\n" : "") +
      `> quote ${i}\n\n`;
    parts.push(s);
    size += s.length;
  }
  return parts.join("");
}
