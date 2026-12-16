// The row/column menu a table grip opens: the line's actions, then the cell background swatches.
import type { Editor } from "@tiptap/core";
import { MenuList } from "../../../ui/MenuList";
import { Popover } from "../../../ui/Popover";
import { colActions, rowActions, type TableAction } from "./actions";
import { Swatches } from "./controls";
import type { Axis } from "./model";
import { snapOf, type TableSnap } from "./useTable";

export interface MenuState {
  axis: Axis;
  el: HTMLElement;
}

interface LineMenuProps {
  editor: Editor;
  menu: MenuState | null;
  popId: string;
  active: number;
  setActive(i: number): void;
  setMenu(m: MenuState | null): void;
  release(): void;
}

const axisName = (menu: MenuState | null): string => (menu?.axis === "row" ? "Row" : "Column");

function lineActions(menu: MenuState | null, snap: TableSnap | null): TableAction[] {
  if (!menu || !snap) return [];
  return menu.axis === "row" ? rowActions(snap) : colActions(snap);
}

export function LineMenu({ editor, menu, popId, active, setActive, setMenu, release }: LineMenuProps) {
  const snap = menu ? snapOf(editor.state) : null;
  return (
    <Popover
      open={!!menu}
      anchor={menu?.el ?? null}
      placement={menu?.axis === "row" ? "right-start" : "bottom-start"}
      fitHeight
      id={popId}
      label={axisName(menu)}
      onClose={(why) => {
        setMenu(null);
        release();
        if (why === "escape") editor.commands.focus();
      }}
    >
      <MenuList
        focusable
        label={axisName(menu)}
        items={lineActions(menu, snap)}
        active={active}
        onActive={setActive}
        onPick={(it) => {
          (it as TableAction).run(editor);
          if (!(it as TableAction).keepOpen) setMenu(null);
        }}
      />
      <div className="os-menu-group">Cell background</div>
      <Swatches
        editor={editor}
        value={snap?.background ?? null}
        onPick={(t) => {
          editor.chain().focus(undefined, { scrollIntoView: false }).osTableSetBackground(t).run();
          setMenu(null);
        }}
      />
    </Popover>
  );
}
