// GET /labels as API.md §10 has it, for the fakes: by name, `q` a name prefix, `limit` <= 50, counts capped at 100.

import type { Label, ListOut } from "./types";

const CAP = 100;

export function labelPage(counts: Map<string, number>, q: URLSearchParams): ListOut<Label> {
  const prefix = (q.get("q") ?? "").toLowerCase();
  const after = q.get("cursor") ?? "";
  const limit = Math.min(50, Math.max(1, Number(q.get("limit")) || 50));
  const names = [...counts.keys()].filter((n) => n.startsWith(prefix) && n > after).toSorted();
  const items = names.slice(0, limit).map((name) => {
    const n = counts.get(name)!;
    return n > CAP ? { name, count: CAP, count_capped: true } : { name, count: n, count_capped: false };
  });
  return { items, next_cursor: names.length > limit ? items[items.length - 1]!.name : null };
}
