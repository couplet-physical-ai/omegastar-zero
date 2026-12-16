// The filters under the search field: space, label, author (a person), updated within, and where the words are.
// Each one is a tab param, so a search reopens (and links) exactly as it was left.

import { Segmented } from "../../host/human";
import { docs } from "../../data/store";
import { personId } from "../../data/people";
import { gatherLabels } from "../../data/labels";
import { useRef } from "react";
import { paths } from "../../data/client";
import { useDocsQuery } from "../../data/hooks";
import { labelCount, type DocSpace, type Label, type Principal, type SearchQuery, type SearchResults } from "../../data/types";
import { Avatar } from "../../shell/ui";
import { SpaceSelect, Typeahead, type Choice } from "../home/kit";
import { hasFilters, type SearchParams, type Updated, type Where } from "./searchModel";

const UPDATED_WORDS: { value: Updated; label: string }[] = [
  { value: "", label: "Updated any time" },
  { value: "7d", label: "Past week" },
  { value: "30d", label: "Past month" },
  { value: "1y", label: "Past year" },
];
const WHERE: { value: Where | "all"; label: string }[] = [
  { value: "all", label: "Everything" },
  { value: "title", label: "Titles" },
  { value: "body", label: "Text" },
];

/** What the search's `author` takes: the person's id (API.md §12); an older server's rows have only their email. */
const authorKey = (p: Principal) => personId(p) ?? p.value ?? "";

const personChoice = (p: Principal): Choice => ({
  id: authorKey(p), label: p.label, sub: p.sublabel, icon: <Avatar person={{ name: p.label, email: p.value ?? p.sublabel ?? "", avatar_url: p.avatar_url }} size={18} />,
});

const labelChoice = (l: Label): Choice => ({ id: l.name, label: l.name, sub: `${labelCount(l)} ${l.count === 1 && !l.count_capped ? "page" : "pages"}` });

/** Labels by name prefix (paged by name, no fuzzy match), with how many pages carry each; "Show more labels" while
 *  the server may hold more (a short or empty page with a cursor is not the end). */
async function findLabels(q: string, from: string | null = null): Promise<Choice[]> {
  const r = await gatherLabels(q.toLowerCase(), 8, from);
  const more: Choice[] = r.cursor ? [{ id: `more:${r.cursor}`, label: "Show more labels", more: () => findLabels(q, r.cursor) }] : [];
  return [...r.items.map(labelChoice), ...more];
}

async function findPeople(q: string): Promise<Choice[]> {
  const r = await docs().principals(q, "person");
  return r.items.filter((p) => p.kind === "person" && authorKey(p)).map(personChoice);
}

/** Said for an author the server hasn't named (no hits by them, or no search yet): never a name the link carried. */
export const SOME_AUTHOR = "An author";

/** The author's name: one the server gave (picked from /principals here, or a hit's author); the link's `by` only
 *  until this search's results are in (a link can pair any name with any id). */
function authorLabel(p: SearchParams, picked: ReadonlyMap<string, string>, hits: SearchResults | undefined, pending: boolean): string {
  const said = picked.get(p.author) ?? hits?.items.find((h) => h.author && (h.author.id === p.author || h.author.email === p.author))?.author?.name;
  if (said) return said;
  return pending && p.by ? p.by : SOME_AUTHOR;
}

export function Filters({ p, set, spaces, query }: { p: SearchParams; set(patch: Partial<Record<keyof SearchParams, string>>): void; spaces: DocSpace[]; query: SearchQuery | null }) {
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  const picked = useRef(new Map<string, string>()).current;
  // The same first page the results show (one cached request): its hits name their authors.
  const hits = useDocsQuery<SearchResults>(query && p.author ? paths.search(query) : null, undefined, { maxAgeMs: 60_000 });
  const pending = !!query && !hits.data && !hits.error;
  const author = p.author ? { id: p.author, label: authorLabel(p, picked, hits.data, pending) } : null;
  const pickAuthor = (c: Choice | null) => {
    if (c) picked.set(c.id, c.label);
    set({ author: c?.id ?? "", by: c?.label ?? "" });
  };
  return (
    <div className="dv-filters" role="group" aria-label="Filters">
      <SpaceSelect value={p.ds} onChange={(ds) => set({ ds })} spaces={spaces} any="All spaces" label="Space" className="dv-f-space" />
      <Typeahead label="Label" placeholder="Any label" search={findLabels} value={p.label ? { id: p.label, label: p.label } : null} onPick={(c) => set({ label: c?.id ?? "" })} className="dv-f-label" />
      <Typeahead label="Author" placeholder="Any author" search={findPeople} value={author} onPick={pickAuthor} className="dv-f-author" />
      <select className="field" aria-label="Updated" value={p.after} onChange={(e) => set({ after: e.target.value })}>
        {UPDATED_WORDS.map((u) => <option key={u.value} value={u.value}>{u.label}</option>)}
      </select>
      {hasFilters(p) && (
        <button type="button" className="btn ghost dv-clear" onClick={() => set({ label: "", author: "", by: "", after: "", in: "" })}>
          Clear filters
        </button>
      )}
      <Segmented size="sm" label="Search in" options={WHERE} value={p.in || "all"} onChange={(v) => set({ in: v === "all" ? "" : v })} />
    </div>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
