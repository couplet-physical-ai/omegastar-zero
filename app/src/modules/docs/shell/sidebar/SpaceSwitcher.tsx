// The doc space the column is about, at the top of the list: its mark and name; clicking opens the switcher
// (find, your personal space, starred, all spaces, Create a space).

import { useMemo, useState } from "react";
import { ChevronsUpDown } from "lucide-react";
import type { DocSpace } from "../../data/types";
import { docsRef } from "../nav";
import { isYours, YOUR_SPACE } from "../personal";
import { Skeleton } from "../ui";
import { CreateSpaceDialog } from "./CreateSpaceDialog";
import type { Open } from "./here";
import { Popover } from "./Popover";
import { SpaceMark } from "./Rows";
import { SpacePicker } from "./SpacePicker";

export interface SpaceSwitcherProps {
  /** The space shown (null: none yet). */
  space: DocSpace | null;
  /** Every space, in switcher order. */
  spaces: DocSpace[];
  /** Nothing to name yet (a cold first load): a still placeholder instead of a jump. */
  cold: boolean;
  /** Your personal space's key (personalKeyOf): undefined before /me is in, null when you have none. */
  mine: string | null | undefined;
  onOpen: Open;
}

function useSwitcher(onOpen: Open) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [creating, setCreating] = useState(false);
  const go = (key: string) => {
    setAnchor(null);
    onOpen(docsRef.space(key));
  };
  const create = () => {
    setAnchor(null);
    setCreating(true);
  };
  return { anchor, setAnchor, creating, setCreating, go, create };
}

function nameFor(space: DocSpace | null, spaces: DocSpace[], mine: string | null | undefined): string {
  if (space) return isYours(space, mine) ? YOUR_SPACE : space.name || "Untitled space";
  return spaces.length ? "Choose a space" : "No spaces yet";
}

export function SpaceSwitcher({ space, spaces, cold, mine, onOpen }: SpaceSwitcherProps) {
  const s = useSwitcher(onOpen);
  const taken = useMemo(() => new Set(spaces.map((x) => x.key)), [spaces]);
  const name = nameFor(space, spaces, mine);
  return (
    <>
      {cold ? (
        <Skeleton rows={1} className="docs-skel docs-switch-skel" />
      ) : (
        <button
          type="button"
          className={`docs-switch${s.anchor ? " open" : ""}`}
          aria-haspopup="dialog"
          aria-expanded={!!s.anchor}
          title="Switch space"
          onClick={(e) => {
            const el = e.currentTarget;
            s.setAnchor((a) => (a ? null : el));
          }}
        >
          <span aria-hidden="true">{space ? <SpaceMark icon={space.icon} name={space.name} personal={space.kind === "personal"} /> : <SpaceMark name="?" />}</span>
          <span className="tt">{name}</span>
          <span className="docs-sr">: switch space</span>
          <ChevronsUpDown size={14} className="docs-switch-chev" aria-hidden />
        </button>
      )}
      {s.anchor && (
        <Popover anchor={s.anchor} placement="below" label="Switch space" width={300} onClose={() => s.setAnchor(null)} className="docs-pop-picker">
          <SpacePicker spaces={spaces} current={space?.key ?? null} mine={mine} onPick={s.go} onCreate={s.create} />
        </Popover>
      )}
      {s.creating && (
        <CreateSpaceDialog
          taken={taken}
          onClose={() => s.setCreating(false)}
          onCreated={(created) => {
            s.setCreating(false);
            onOpen(docsRef.space(created.key));
          }}
        />
      )}
    </>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
