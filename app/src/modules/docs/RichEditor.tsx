import { EditorContent, NodeViewWrapper, ReactNodeViewRenderer, useEditor, type Editor, type NodeViewProps } from "@tiptap/react";
import { Image } from "@tiptap/extension-image";
import { Link } from "@tiptap/extension-link";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { Table, TableCell, TableHeader, TableRow } from "@tiptap/extension-table";
import { StarterKit } from "@tiptap/starter-kit";
import { type CSSProperties, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { api } from "../../api/client";
import { useAuthedSrc } from "../../api/useAuthedSrc";
import { Button, Dialog, findTrigger, Input, menuKey, PeopleMenu, usePeopleResults } from "../../ui";
import { type PersonRef, rememberPerson } from "../../ui/peopleSearch";
import { type InlineChild, mentionNodes, mentionSpanAt, personOfHref } from "./mentions";
import type { Attachment, DocContent } from "./types";

interface SlashRange {
  from: number;
  to: number;
  query: string;
}

interface SlashAction {
  id: string;
  label: string;
  keywords: string;
  run: (editor: Editor) => void;
}

function ImageNodeView({ node }: NodeViewProps) {
  const src = useAuthedSrc(typeof node.attrs.src === "string" ? node.attrs.src : null);
  return <NodeViewWrapper as="div" className="docs-editor__image-node">{src ? <img src={src} alt={String(node.attrs.alt ?? "")} title={String(node.attrs.title ?? "")} /> : <span>Loading image…</span>}</NodeViewWrapper>;
}

const DocumentImage = Image.extend({ addNodeView: () => ReactNodeViewRenderer(ImageNodeView) });

const extensions = [
  StarterKit.configure({ link: false }),
  // `person:` links are mentions (contract/mentions.md); without the protocol Link would drop their href.
  Link.configure({ openOnClick: false, autolink: true, protocols: ["person"] }),
  TaskList,
  TaskItem.configure({ nested: true }),
  Table.configure({ resizable: true }),
  TableRow,
  TableHeader,
  TableCell,
  DocumentImage.configure({ inline: false, allowBase64: false }),
];

function findSlash(editor: Editor): SlashRange | null {
  const { $from } = editor.state.selection;
  if (!$from.parent.isTextblock) return null;
  const before = $from.parent.textBetween(0, $from.parentOffset, "\n", "\uFFFC");
  const match = /(?:^|\s)\/([^\n]*)$/.exec(before);
  if (!match) return null;
  const slashOffset = before.lastIndexOf("/");
  return { from: $from.start() + slashOffset, to: $from.pos, query: match[1] ?? "" };
}

const actions: SlashAction[] = [
  { id: "heading", label: "Heading", keywords: "title h1", run: (editor) => editor.chain().focus().toggleHeading({ level: 1 }).run() },
  { id: "bullet", label: "Bulleted list", keywords: "list bullets", run: (editor) => editor.chain().focus().toggleBulletList().run() },
  { id: "task", label: "Task list", keywords: "todo checkbox", run: (editor) => editor.chain().focus().toggleTaskList().run() },
  { id: "table", label: "Table", keywords: "grid rows columns", run: (editor) => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run() },
  { id: "code", label: "Code block", keywords: "code snippet", run: (editor) => editor.chain().focus().toggleCodeBlock().run() },
];

/** The `@` being typed before the caret, unless it sits in a mention already. */
function findMention(editor: Editor): SlashRange | null {
  const { $from, empty } = editor.state.selection;
  if (!empty || !$from.parent.isTextblock || $from.parent.type.spec.code) return null;
  const before = $from.parent.textBetween(0, $from.parentOffset, "\n", "\uFFFC");
  const trigger = findTrigger(before, before.length);
  if (!trigger) return null;
  const from = $from.start() + trigger.start;
  const inMention = editor.state.doc.nodeAt(from)?.marks.some((mark) => mark.type.name === "link" && personOfHref(String(mark.attrs.href ?? "")));
  return inMention ? null : { from, to: $from.pos, query: trigger.query };
}

function updateSlash(editor: Editor, setSlash: (value: SlashRange | null) => void, setMention: (value: SlashRange | null) => void) {
  setSlash(findSlash(editor));
  setMention(findMention(editor));
}

interface RichEditorProps {
  content: DocContent;
  editable: boolean;
  onChange: (content: DocContent) => void;
  onUpload: (file: File) => Promise<Attachment>;
  /** Opens an app path, such as a mentioned person's profile. */
  onOpen?: (path: string) => void;
}

export function RichEditor({ content, editable, onChange, onUpload, onOpen }: RichEditorProps) {
  const [slash, setSlash] = useState<SlashRange | null>(null);
  const [mention, setMention] = useState<SlashRange | null>(null);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const [mentionHighlight, setMentionHighlight] = useState({ query: "", index: 0 });
  const mentionList = useId();
  const box = useRef<HTMLDivElement>(null);
  const [activeSelection, setActiveSelection] = useState({ query: "", index: 0 });
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkHref, setLinkHref] = useState("");
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const lastContent = useRef(JSON.stringify(content));

  const editor = useEditor({
    extensions,
    content,
    editable,
    immediatelyRender: false,
    editorProps: {
      attributes: { class: "docs-editor__content", "aria-label": "Page content" },
      handleKeyDown: (view, event) => {
        const { selection } = view.state;
        if (event.key !== "Backspace" || !selection.empty) return false;
        const children: InlineChild[] = [];
        selection.$from.parent.forEach((child) => children.push(child));
        const span = mentionSpanAt(children, selection.$from.parentOffset - 1);
        if (!span) return false;
        const start = selection.$from.start();
        view.dispatch(view.state.tr.delete(start + span.start, start + span.end));
        return true;
      },
      handleClick: (_view, _position, event) => {
        if (!(event.target instanceof Element)) return false;
        const link = event.target.closest<HTMLAnchorElement>("a");
        const href = link?.getAttribute("href");
        if (!link || !href?.startsWith("/api/v1/docs/attachments/")) return false;
        event.preventDefault();
        const fileName = link.textContent?.trim() || "attachment";
        const download = (url: string) => {
          const anchor = document.createElement("a");
          anchor.href = url;
          anchor.download = fileName;
          anchor.target = "_blank";
          anchor.hidden = true;
          document.body.append(anchor);
          anchor.click();
          anchor.remove();
          if (url.startsWith("blob:")) window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
        };
        if (api.needsBlobUrl()) void api.blobUrl(href).then(download, () => setUploadError("This attachment could not be opened."));
        else download(api.url(href));
        return true;
      },
    },
    onUpdate: ({ editor: current }) => {
      if (!current.isEditable) return;
      const next = current.getJSON();
      const serialized = JSON.stringify(next);
      if (serialized !== lastContent.current) {
        lastContent.current = serialized;
        onChange(next);
      }
      updateSlash(current, setSlash, setMention);
    },
    onSelectionUpdate: ({ editor: current }) => updateSlash(current, setSlash, setMention),
    onBlur: () => setMention(null),
  });
  useEffect(() => {
    editor?.setEditable(editable);
  }, [editor, editable]);

  const mentionOpen = editable && mention !== null && mention.from !== dismissed && slash === null;
  const mentionQuery = mention?.query ?? "";
  const people = usePeopleResults(mentionQuery, { active: mentionOpen });
  const mentionActive = mentionHighlight.query === mentionQuery ? Math.min(mentionHighlight.index, Math.max(0, people.people.length - 1)) : 0;
  const [mentionPlace, setMentionPlace] = useState<CSSProperties | null>(null);
  useEffect(() => {
    const frameBox = box.current;
    if (!editor || !mentionOpen || !mention || !frameBox) return undefined;
    const place = () => {
      const at = editor.view.coordsAtPos(mention.from);
      const frame = frameBox.getBoundingClientRect();
      const left = Math.max(0, Math.min(at.left - frame.left, frame.width - 320));
      setMentionPlace({ top: at.bottom - frame.top + 6, left, width: Math.min(320, frame.width) });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [editor, mentionOpen, mention]);

  // The editor is a combobox while the list is open, so screen readers follow the highlighted person.
  useEffect(() => {
    const dom = editor?.view.dom;
    if (!dom) return;
    const showing = mentionOpen && people.people.length > 0;
    dom.setAttribute("aria-expanded", String(showing));
    if (showing) {
      dom.setAttribute("aria-controls", mentionList);
      dom.setAttribute("aria-activedescendant", `${mentionList}-${mentionActive}`);
    } else {
      dom.removeAttribute("aria-controls");
      dom.removeAttribute("aria-activedescendant");
    }
  }, [editor, mentionOpen, people.people.length, mentionList, mentionActive]);

  /** A mention opens the profile when reading, or with Ctrl or ⌘ held while editing; it is never followed as a URL. */
  const openMention = (event: MouseEvent<HTMLDivElement>) => {
    if (!(event.target instanceof Element)) return;
    const person = personOfHref(event.target.closest("a[href]")?.getAttribute("href") ?? "");
    if (!person) return;
    event.preventDefault();
    if (editor?.isEditable && !event.metaKey && !event.ctrlKey) return;
    onOpen?.(`/people/${encodeURIComponent(person)}`);
  };

  const pickPerson = (person: PersonRef) => {
    if (!editor || !mention) return;
    rememberPerson(person);
    editor.chain().focus().deleteRange({ from: mention.from, to: mention.to }).insertContent(mentionNodes(person)).run();
    setMention(null);
  };

  const slashQuery = slash?.query.trim().toLowerCase() ?? "";
  const filtered = useMemo(() => actions.filter((action) => !slashQuery || `${action.label} ${action.keywords}`.toLowerCase().includes(slashQuery)), [slashQuery]);
  const activeIndex = activeSelection.query === slashQuery ? activeSelection.index : 0;

  const choose = (action: SlashAction) => {
    if (!editor || !slash) return;
    editor.chain().focus().deleteRange({ from: slash.from, to: slash.to }).run();
    setSlash(null);
    action.run(editor);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      setLinkOpen(true);
      return;
    }
    if (mentionOpen && mention && (people.people.length > 0 || event.key === "Escape")) {
      const action = menuKey(event.key, mentionActive, people.people.length);
      if (action) {
        event.preventDefault();
        event.stopPropagation();
        if ("move" in action) setMentionHighlight({ query: mentionQuery, index: action.move });
        else if ("pick" in action) {
          const person = people.people[action.pick];
          if (person) pickPerson(person);
        } else setDismissed(mention.from);
        return;
      }
    }
    if (!slash || filtered.length === 0) return;
    if (["ArrowDown", "ArrowUp", "Enter", "Escape"].includes(event.key)) event.stopPropagation();
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActiveSelection({ query: slashQuery, index: (activeIndex + step + filtered.length) % filtered.length });
    } else if (event.key === "Enter") {
      event.preventDefault();
      const action = filtered[activeIndex];
      if (action) choose(action);
    } else if (event.key === "Escape") {
      event.preventDefault();
      setSlash(null);
    }
  };

  const upload = async (file?: File) => {
    if (!file || !editor) return;
    setUploading(true);
    setUploadError("");
    try {
      const attachment = await onUpload(file);
      const href = `/api/v1/docs/attachments/${encodeURIComponent(attachment.id)}`;
      editor.chain().focus().run();
      if (file.type.startsWith("image/")) editor.chain().focus().setImage({ src: href, alt: file.name, title: file.name }).run();
      else editor.chain().focus().insertContent([
        { type: "text", text: " " },
        { type: "text", text: file.name, marks: [{ type: "link", attrs: { href } }] },
        { type: "text", text: " " },
      ]).run();
    } catch (failure) {
      setUploadError(failure instanceof Error ? failure.message : "The file could not be uploaded.");
    } finally {
      setUploading(false);
      if (fileInput.current) fileInput.current.value = "";
    }
  };

  const applyLink = () => {
    if (!editor || !linkHref.trim()) return;
    editor.chain().focus().extendMarkRange("link").setLink({ href: linkHref.trim() }).run();
    setLinkOpen(false);
    setLinkHref("");
  };

  if (!editor) return <div className="docs-editor__loading" role="status">Opening editor…</div>;
  return (
    <div className="docs-editor" ref={box} onKeyDownCapture={onKeyDown} onClick={openMention}>
      {editable && (
        <div className="docs-editor__toolbar" role="toolbar" aria-label="Text formatting" onMouseDown={(event) => event.preventDefault()}>
          <Button size="sm" aria-label="Bold" title="Bold (Ctrl+B)" onClick={() => editor.chain().focus().toggleBold().run()}><strong>B</strong></Button>
          <Button size="sm" aria-label="Italic" title="Italic (Ctrl+I)" onClick={() => editor.chain().focus().toggleItalic().run()}><em>I</em></Button>
          <Button size="sm" aria-label="Heading" title="Heading" onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}>H2</Button>
          <Button size="sm" aria-label="Bulleted list" title="Bulleted list" onClick={() => editor.chain().focus().toggleBulletList().run()}>List</Button>
          <Button size="sm" aria-label="Task list" title="Task list" onClick={() => editor.chain().focus().toggleTaskList().run()}>Tasks</Button>
          <Button size="sm" aria-label="Insert table" title="Insert table" onClick={() => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()}>Table</Button>
          <Button size="sm" aria-label="Code block" title="Code block" onClick={() => editor.chain().focus().toggleCodeBlock().run()}>Code</Button>
          <Button size="sm" aria-label="Add link" title="Add link" onClick={() => setLinkOpen(true)}>Link</Button>
          <Button size="sm" aria-label="Upload image or attachment" title="Upload image or attachment" busy={uploading} onClick={() => fileInput.current?.click()}>Upload</Button>
          <input ref={fileInput} className="docs-editor__file" type="file" aria-label="Choose image or attachment" onChange={(event) => void upload(event.currentTarget.files?.[0])} />
        </div>
      )}
      {uploadError && <p className="docs-message docs-message--error" role="alert">{uploadError}</p>}
      {slash && editable && filtered.length > 0 && (
        <div className="docs-slash" role="listbox" aria-label="Insert block">
          <span className="docs-slash__label">Insert block</span>
          {filtered.map((action, index) => (
            <button key={action.id} type="button" role="option" aria-selected={activeIndex === index} onMouseDown={(event) => event.preventDefault()} onClick={() => choose(action)}>
              {action.label}
            </button>
          ))}
        </div>
      )}
      {mentionOpen && mentionPlace ? (
        <PeopleMenu id={mentionList} query={mentionQuery} results={people} active={mentionActive} onActive={(index) => setMentionHighlight({ query: mentionQuery, index })} onPick={pickPerson} style={mentionPlace} className="ui-people-menu--at" />
      ) : null}
      <EditorContent editor={editor} />
      <Dialog open={linkOpen} onClose={() => setLinkOpen(false)} title="Add a link" footer={<><Button onClick={() => setLinkOpen(false)}>Cancel</Button><Button variant="primary" onClick={applyLink}>Apply link</Button></>}>
        <label className="docs-field"><span>Address</span><Input type="url" value={linkHref} placeholder="https://example.com" autoFocus onChange={(event) => setLinkHref(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") applyLink(); }} /></label>
      </Dialog>
    </div>
  );
}
