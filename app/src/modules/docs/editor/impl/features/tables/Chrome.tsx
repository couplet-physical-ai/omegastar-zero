// The table editing chrome (lazy chunk): floating toolbar, row/column handles and the size picker.
import type { Editor } from "@tiptap/core";
import { TableHandles } from "./Handles";
import { TablePicker } from "./Picker";
import { TableToolbar } from "./Toolbar";
import { useBus, useEditorActive, useTableSnap } from "./useTable";
import "./tables.css";

export default function TableChrome({ editor }: { editor: Editor }) {
  const bus = useBus(editor);
  const snap = useTableSnap(editor);
  const active = useEditorActive(editor);
  return (
    <>
      {snap ? <TableToolbar editor={editor} snap={snap} show={active} /> : null}
      <TableHandles editor={editor} />
      {bus.picker ? <TablePicker editor={editor} req={bus.picker} /> : null}
    </>
  );
}
