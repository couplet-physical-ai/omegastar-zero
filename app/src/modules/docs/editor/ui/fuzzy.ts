// Small fuzzy matcher for menus: prefix > word start > substring > subsequence; 0 = no match.
const norm = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "");

export function fuzzyScore(query: string, text: string): number {
  const q = norm(query.trim());
  if (!q) return 1;
  const t = norm(text);
  if (t.startsWith(q)) return 100 - Math.min(t.length - q.length, 50) / 10;
  const word = t.search(new RegExp(`(^|[\\s/_.-])${q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  if (word >= 0) return 80 - word / 10;
  const sub = t.indexOf(q);
  if (sub >= 0) return 60 - sub / 10;
  let i = 0;
  let gaps = 0;
  for (const c of t) {
    if (c === q[i]) i += 1;
    else if (i > 0) gaps += 1;
    if (i === q.length) return Math.max(1, 40 - gaps);
  }
  return 0;
}

/** Best score of `query` against any of the strings. */
export function bestScore(query: string, texts: string[]): number {
  let best = 0;
  for (const t of texts) best = Math.max(best, fuzzyScore(query, t));
  return best;
}

/** Items that match, best first; ties keep the input order (so "recent first" survives). */
export function fuzzyFilter<T>(query: string, items: T[], texts: (item: T) => string[]): T[] {
  if (!query.trim()) return items;
  return items
    .map((item, i) => ({ item, i, s: bestScore(query, texts(item)) }))
    .filter((x) => x.s > 0)
    .toSorted((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.item);
}
