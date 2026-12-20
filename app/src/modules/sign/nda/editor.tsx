// The NDA wording editor: Tiptap (MIT) with the Docs editor's document styles, plus three nodes of its own:
// a fill-in field (inline), the signature block and a page break. The Docs editor itself is bound to a Yjs
// document and the Docs schema. So this one is a plain Tiptap editor on HTML, which is what the NDA API takes.
import { type Editor, type JSONContent, Node, mergeAttributes } from "@tiptap/core";
import { NodeSelection } from "@tiptap/pm/state";
import { TableKit } from "@tiptap/extension-table";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { useEffect, useState } from "react";

import { Button, Menu } from "../../../ui";
import { FIELDS, fieldLabel } from "./types";

/** `values` fills the fields in, for a copy as it was sent; without it a field shows its name. */
const NdaField = Node.create<{ values: Readonly<Record<string, string>> | null }>({
  name: "ndaField",
  addOptions() {
    return { values: null };
  },
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      key: {
        default: "counterparty_name",
        parseHTML: (element: HTMLElement) => element.getAttribute("data-field"),
        renderHTML: (attributes: { key: string }) => ({ "data-field": attributes.key }),
      },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-field]" }];
  },
  renderHTML({ node, HTMLAttributes }) {
    const key = node.attrs.key as string;
    const value = this.options.values?.[key];
    if (value !== undefined) return ["span", mergeAttributes(HTMLAttributes, { class: "nda-field nda-field--filled", contenteditable: "false" }), value];
    return ["span", mergeAttributes(HTMLAttributes, { class: "nda-field", contenteditable: "false" }), fieldLabel(key)];
  },
  renderText({ node }) {
    return `[${fieldLabel(node.attrs.key as string)}]`;
  },
});

const NdaSignatures = Node.create({
  name: "ndaSignatures",
  group: "block",
  atom: true,
  selectable: true,
  parseHTML() {
    return [{ tag: "div[data-signatures]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(HTMLAttributes, { "data-signatures": "", class: "nda-block", contenteditable: "false" }),
      ["span", { class: "nda-block__title" }, "Signature block"],
      ["span", { class: "nda-block__text" }, "Signature, name, title, company, notice address and date for each signer."],
    ];
  },
});

const NdaPageBreak = Node.create({
  name: "ndaPageBreak",
  group: "block",
  atom: true,
  selectable: true,
  parseHTML() {
    return [{ tag: "div[data-page-break]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(HTMLAttributes, { "data-page-break": "", class: "nda-break", contenteditable: "false" }),
      ["span", {}, "Page break"],
    ];
  },
});

export const EXTENSIONS = [
  StarterKit.configure({
    blockquote: false,
    code: false,
    codeBlock: false,
    horizontalRule: false,
    strike: false,
    // The wording ends where the admin ends it: no empty paragraph added after a final list or table.
    trailingNode: false,
    heading: { levels: [1, 2, 3] },
    link: { openOnClick: false, autolink: false, protocols: ["mailto"] },
  }),
  TableKit.configure({ table: { resizable: false } }),
  NdaField,
  NdaSignatures,
  NdaPageBreak,
];

/** Inserts at the cursor; with the signature block or a page break selected, right after it instead of over it. */
function insert(editor: Editor, content: JSONContent): void {
  const { selection } = editor.state;
  if (selection instanceof NodeSelection && selection.node.isBlock) {
    const block = content.type === "ndaField" ? { type: "paragraph", content: [content] } : content;
    editor.chain().focus().insertContentAt(selection.to, block).run();
    return;
  }
  editor.chain().focus().insertContent(content).run();
}

/** The toolbar's state before the editor is mounted. */
const IDLE = { bold: false, italic: false, underline: false, h1: false, h2: false, bullets: false, numbers: false, undo: false, redo: false, signatures: true };

/** The extensions with the fields filled in from `values`. */
function filled(values: Readonly<Record<string, string>>) {
  return EXTENSIONS.map((extension) => (extension === NdaField ? NdaField.configure({ values }) : extension));
}

export interface NdaEditorProps {
  /** The wording to start from; a new value replaces the editor's content. */
  html: string;
  label: string;
  readOnly?: boolean;
  /** Read only, with the fields showing these values (a copy as sent). Fixed for the editor's life. */
  values?: Readonly<Record<string, string>>;
  onChange: (html: string) => void;
}

function Tool({ label, active, disabled, onClick, children }: { label: string; active?: boolean; disabled?: boolean; onClick: () => void; children: string }) {
  return (
    <Button size="sm" variant={active ? "primary" : "ghost"} aria-label={label} aria-pressed={active} disabled={disabled} onClick={onClick}>
      {children}
    </Button>
  );
}

/** Rich text for the NDA wording, with fill-in fields inserted as fields. */
export function NdaEditor({ html, label, readOnly = false, values, onChange }: NdaEditorProps) {
  const [extensions] = useState(() => (values ? filled(values) : EXTENSIONS));
  const editor: Editor | null = useEditor({
    extensions,
    content: html,
    editable: !readOnly,
    immediatelyRender: true,
    shouldRerenderOnTransaction: false,
    editorProps: { attributes: { class: "nda-doc__body", "aria-label": label, role: "textbox", "aria-multiline": "true" } },
    onUpdate: ({ editor: current }) => onChange(current.getHTML()),
  });
  // Tiptap may destroy a first editor instance before React mounts it; only a mounted, live one is touched.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    if (editor.getHTML() !== html) editor.commands.setContent(html, { emitUpdate: false });
  }, [editor, html]);
  useEffect(() => {
    if (editor && !editor.isDestroyed && editor.isEditable === readOnly) editor.setEditable(!readOnly, false);
  }, [editor, readOnly]);
  const state = useEditorState({
    editor,
    selector: ({ editor: e }) => (!e || e.isDestroyed ? IDLE : {
      bold: e.isActive("bold"),
      italic: e.isActive("italic"),
      underline: e.isActive("underline"),
      h1: e.isActive("heading", { level: 1 }),
      h2: e.isActive("heading", { level: 2 }),
      bullets: e.isActive("bulletList"),
      numbers: e.isActive("orderedList"),
      undo: e.can().undo(),
      redo: e.can().redo(),
      signatures: (() => {
        let found = false;
        e.state.doc.descendants((node) => {
          if (node.type.name === "ndaSignatures") found = true;
          return !found;
        });
        return found;
      })(),
    }),
  });
  return (
    <div className="nda-editor">
      {readOnly ? null : (
        <div className="nda-toolbar" role="toolbar" aria-label="Formatting">
          <Tool label="Bold" active={state.bold} onClick={() => editor.chain().focus().toggleBold().run()}>
            B
          </Tool>
          <Tool label="Italic" active={state.italic} onClick={() => editor.chain().focus().toggleItalic().run()}>
            I
          </Tool>
          <Tool label="Underline" active={state.underline} onClick={() => editor.chain().focus().toggleUnderline().run()}>
            U
          </Tool>
          <span className="nda-toolbar__sep" aria-hidden="true" />
          <Tool label="Title" active={state.h1} onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}>
            H1
          </Tool>
          <Tool label="Heading" active={state.h2} onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}>
            H2
          </Tool>
          <Tool label="Bulleted list" active={state.bullets} onClick={() => editor.chain().focus().toggleBulletList().run()}>
            List
          </Tool>
          <Tool label="Numbered list" active={state.numbers} onClick={() => editor.chain().focus().toggleOrderedList().run()}>
            1.
          </Tool>
          <span className="nda-toolbar__sep" aria-hidden="true" />
          <Menu
            placement="down-start"
            renderTrigger={(props) => (
              <Button size="sm" icon="plus" {...props}>
                Field
              </Button>
            )}
            items={FIELDS.map((field) => ({
              label: field.label,
              onSelect: () => insert(editor, { type: "ndaField", attrs: { key: field.key } }),
            }))}
          />
          <Menu
            placement="down-start"
            renderTrigger={(props) => (
              <Button size="sm" icon="plus" {...props}>
                Block
              </Button>
            )}
            items={[
              ...(state.signatures ? [] : [{ label: "Signature block", onSelect: () => insert(editor, { type: "ndaSignatures" }) }]),
              { label: "Page break", onSelect: () => insert(editor, { type: "ndaPageBreak" }) },
            ]}
          />
          <span className="nda-toolbar__sep" aria-hidden="true" />
          <Tool label="Undo" disabled={!state.undo} onClick={() => editor.chain().focus().undo().run()}>
            Undo
          </Tool>
          <Tool label="Redo" disabled={!state.redo} onClick={() => editor.chain().focus().redo().run()}>
            Redo
          </Tool>
        </div>
      )}
      <div className="nda-doc">
        <EditorContent editor={editor} />
      </div>
    </div>
  );
}

export default NdaEditor;
