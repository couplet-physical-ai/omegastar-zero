// "New page" from outside the tree (the sidebar's Pages header, a space view): the mounted tree of that space makes
// the page, shows it at once in rename mode, and opens it once named.

type Start = (parent: string | null) => void;

const trees = new Map<string, Start>();

/** The tree of `space` takes new-page requests while mounted (and editable). */
export function onNewPage(space: string, start: Start): () => void {
  trees.set(space, start);
  return () => {
    if (trees.get(space) === start) trees.delete(space);
  };
}

/** Start a new page in `space` (under `parent`, else at the top level); false when no editable tree of it is shown. */
export function startNewPage(space: string, parent: string | null = null): boolean {
  const start = trees.get(space);
  if (!start) return false;
  start(parent);
  return true;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
