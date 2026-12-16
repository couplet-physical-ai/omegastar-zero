// Small words and states the rail's tabs share: a version's name, kind and author, and a quiet load failure.

import type { Version } from "../../../data/types";
import { writerLabel } from "../../../shell/ui";

const KIND: Record<Version["kind"], string> = { auto: "Edited", named: "Named", restore: "Restored", import: "Imported", agent: "Agent edit" };

export const versionTitle = (v: Pick<Version, "label" | "number">) => v.label?.trim() || `Version ${v.number}`;

/** "Edited", or for the snapshot taken before a restore, what it was saved before. */
export const kindWord = (v: Pick<Version, "kind" | "restored_from">) => (v.kind === "restore" && v.restored_from ? `Saved before restoring version ${v.restored_from}` : KIND[v.kind]);

/** "Ada Lovelace", "Scribe for Ada Lovelace" when an agent wrote it for her, "Scribe" when for nobody. */
export const versionAuthor = (v: Pick<Version, "author" | "agent">) => writerLabel(v.author, v.agent);

export function RailError({ what, retry }: { what: string; retry(): void }) {
  return (
    <p className="dx-rail-note" role="status">
      Couldn't load {what}.{" "}
      <button type="button" className="dx-linkish" onClick={retry}>Try again</button>
    </p>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
