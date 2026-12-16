// "New page" for the sidebar's Pages header: shown only when you can edit the space; the tree below makes the page
// at the top level and puts it in rename mode, then opens it once named.

import { Plus } from "lucide-react";
import { useTree } from "../../../data/hooks";
import { canEditSpace } from "./model";
import { startNewPage } from "./newPage";
import "./tree.css";

export function NewPageButton({ spaceKey, className }: { spaceKey: string | null; className?: string }) {
  const { data } = useTree(spaceKey);
  if (!spaceKey || !canEditSpace(data?.space.my_level)) return null;
  return (
    <button type="button" className={className ? `pt-new ${className}` : "pt-new"} aria-label="New page" title="New page" onClick={() => startNewPage(spaceKey, null)}>
      <Plus size={14} aria-hidden />
    </button>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
