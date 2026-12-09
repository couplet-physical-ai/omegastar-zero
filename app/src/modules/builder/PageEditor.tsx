import { useCallback, useState } from "react";

import { listApis } from "../../platform/api";
import { pageAddress, sectionAddress, spaceAddress } from "../../platform/layout";
import type { LayoutNode, LayoutOp } from "../../platform/types";
import { useAsync } from "../../platform/useAsync";
import { NOCODE_VIEWS, VIEW_TITLES, isNoCodeView, useApiSpec, type NoCodeView } from "../../platform/views/sections";
import { Button, Checkbox, Dialog, EmptyState, Field, IconButton, Input, Select, Textarea } from "../../ui";
import { freshName, slugify } from "./specEdit";

type Push = (op: LayoutOp) => void;

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const names = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

function useApis() {
  const load = useCallback(() => listApis(), []);
  return useAsync("apis", load).data ?? [];
}

/** Text that commits on blur or Enter. */
function CommitInput({ value, onCommit, label, placeholder }: { value: string; onCommit: (v: string) => void; label: string; placeholder?: string }) {
  const [text, setText] = useState(value);
  const [seen, setSeen] = useState(value);
  if (seen !== value) {
    setSeen(value);
    setText(value);
  }
  const commit = () => {
    if (text !== value) onCommit(text);
  };
  return (
    <Input
      aria-label={label}
      value={text}
      placeholder={placeholder}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit();
      }}
    />
  );
}

/** The API and collection a view reads, and which of its fields it shows. */
export function Binding({ api, collection, fields, onChange }: { api: string; collection: string; fields: string[]; onChange: (p: { api?: string; collection?: string; fields?: string[] }) => void }) {
  const apis = useApis();
  const spec = useApiSpec(api || undefined);
  const collections = spec.data ? Object.keys(spec.data.collections) : [];
  const c = spec.data?.collections[collection];
  return (
    <div className="bd-stack">
      <div className="bd-row">
        <Field label="API">
          {(id) => (
            <Select
              id={id}
              value={api}
              onChange={(v) => onChange({ api: v, collection: "", fields: [] })}
              options={[{ value: "", label: "Pick an API" }, ...apis.map((a) => ({ value: a.slug, label: a.title }))]}
            />
          )}
        </Field>
        <Field label="Collection">
          {(id) => (
            <Select
              id={id}
              value={collection}
              disabled={!api}
              onChange={(v) => onChange({ collection: v, fields: [] })}
              options={[{ value: "", label: "Pick a collection" }, ...collections.map((n) => ({ value: n, label: spec.data?.collections[n]?.title || n }))]}
            />
          )}
        </Field>
      </div>
      {c ? (
        <div className="bd-field-picks">
          <span className="bd-label">Fields {fields.length === 0 ? <span className="pf-muted">(all)</span> : null}</span>
          <div className="bd-field-picks__list">
            {Object.keys(c.fields).map((f) => (
              <Checkbox
                key={f}
                label={c.fields[f]?.title ?? f}
                checked={fields.includes(f)}
                onChange={(on) => onChange({ fields: on ? [...fields, f] : fields.filter((x) => x !== f) })}
              />
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function SectionEditor({ page, node, index, count, push }: { page: string; node: LayoutNode; index: number; count: number; push: Push }) {
  const addr = sectionAddress(page, node.id);
  const p = node.props ?? {};
  const setProps = (props: Record<string, unknown>) => push({ op: "set", target: addr, values: { props } });
  const view = isNoCodeView(node.component) ? node.component : null;
  return (
    <div className="bd-view" data-hidden={node.hidden || undefined}>
      <div className="bd-view__head">
        <span className="bd-tag">{view ? VIEW_TITLES[view] : (node.component ?? "section")}</span>
        <CommitInput label="View title" placeholder="Title (optional)" value={node.title ?? ""} onCommit={(title) => push({ op: "set", target: addr, values: { title } })} />
        <span className="bd-spacer" />
        <IconButton icon="arrowLeft" className="bd-rot-up" size="sm" label="Move up" disabled={index === 0} onClick={() => push({ op: "move", target: addr, index: index - 1 })} />
        <IconButton icon="arrowRight" className="bd-rot-down" size="sm" label="Move down" disabled={index >= count - 1} onClick={() => push({ op: "move", target: addr, index: index + 1 })} />
        <IconButton icon="trash" size="sm" label="Remove view" onClick={() => push({ op: "remove", target: addr })} />
      </div>
      {view === "os.text" ? (
        <Textarea aria-label="Text" rows={3} defaultValue={str(p.text)} onBlur={(e) => e.target.value !== str(p.text) && setProps({ text: e.target.value })} />
      ) : view ? (
        <>
          <Binding api={str(p.api)} collection={str(p.collection)} fields={names(p.fields)} onChange={setProps} />
          {view === "os.table" ? (
            <div className="bd-row bd-row--checks">
              <Checkbox label="Create" checked={p.create !== false} onChange={(on) => setProps({ create: on })} />
              <Checkbox label="Edit" checked={p.edit !== false} onChange={(on) => setProps({ edit: on })} />
              <Checkbox label="Delete" checked={p.delete !== false} onChange={(on) => setProps({ delete: on })} />
              <label className="bd-inline">
                Rows per page
                <Input aria-label="Rows per page" type="number" min={1} max={200} className="bd-num" value={typeof p.pageSize === "number" ? p.pageSize : 25} onChange={(e) => setProps({ pageSize: Number(e.target.value) || 25 })} />
              </label>
            </div>
          ) : null}
          {view === "os.form" ? (
            <Field label="Button label">{(id) => <Input id={id} defaultValue={str(p.submitLabel)} placeholder="Create" onBlur={(e) => e.target.value !== str(p.submitLabel) && setProps({ submitLabel: e.target.value })} />}</Field>
          ) : null}
          {view === "os.record" ? (
            <Field label="Record id" hint="Leave empty to use the page's ?id= parameter, or write {{params.x}}.">
              {(id) => <Input id={id} mono defaultValue={str(p.id)} placeholder="{{params.id}}" onBlur={(e) => e.target.value !== str(p.id) && setProps({ id: e.target.value || null })} />}
            </Field>
          ) : null}
        </>
      ) : (
        <p className="pf-muted pf-small">This view comes from {node.component ?? "the app"}; it can be renamed, moved or hidden.</p>
      )}
    </div>
  );
}

/** Edits one page: its title and its views (sections), as ops on the selected layer. */
export function PageEditor({ page, push, address, onRemoved }: { page: LayoutNode; push: Push; address: string; onRemoved: () => void }) {
  const [adding, setAdding] = useState<NoCodeView>("os.table");
  const sections = page.sections ?? [];
  const isPlugin = page.source === "plugin";
  return (
    <div className="bd-page-editor">
      <div className="bd-section__head">
        <h2>{page.title ?? page.id}</h2>
        {page.hidden ? <span className="bd-tag">hidden</span> : null}
        <span className="bd-spacer" />
        <Button size="sm" onClick={() => push({ op: page.hidden ? "show" : "hide", target: address })}>
          {page.hidden ? "Show page" : "Hide page"}
        </Button>
        <Button
          size="sm"
          variant="danger"
          onClick={() => {
            push({ op: "remove", target: address });
            onRemoved();
          }}
        >
          Remove page
        </Button>
      </div>
      <div className="bd-row">
        <Field label="Title">{() => <CommitInput label="Page title" value={page.title ?? ""} onCommit={(title) => push({ op: "set", target: address, values: { title } })} />}</Field>
        <Field label="Address">{() => <code className="bd-code">/p/{encodeURIComponent(page.id)}</code>}</Field>
      </div>
      {isPlugin ? (
        <EmptyState icon="box" title={`Rendered by the plugin ${page.plugin ?? ""}`} body="Plugin pages draw themselves; you can rename, hide or move them in the sidebar." />
      ) : (
        <>
          {sections.length === 0 ? <p className="pf-muted">No views yet.</p> : null}
          {sections.map((s, i) => (
            <SectionEditor key={s.id} page={page.id} node={s} index={i} count={sections.length} push={push} />
          ))}
          <div className="bd-row bd-row--end">
            <Select aria-label="View type" value={adding} onChange={(v) => setAdding(v as NoCodeView)} options={NOCODE_VIEWS.map((v) => ({ value: v, label: VIEW_TITLES[v] }))} />
            <Button
              icon="plus"
              onClick={() => {
                const taken = Object.fromEntries(sections.map((s) => [s.id, true]));
                push({ op: "add", parent: address, node: { id: freshName(taken, adding.slice(3)), kind: "section", component: adding, props: {} } });
              }}
            >
              Add view
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

/** A new no-code page with one view, and optionally its entry in a space. */
export function NewPageDialog({ spaces, taken, onCreate, onClose }: { spaces: LayoutNode[]; taken: string[]; onCreate: (ops: LayoutOp[], id: string) => void; onClose: () => void }) {
  const [title, setTitle] = useState("");
  const [space, setSpace] = useState(spaces[0]?.id ?? "");
  const [view, setView] = useState<NoCodeView>("os.table");
  const [binding, setBinding] = useState<{ api: string; collection: string; fields: string[] }>({ api: "", collection: "", fields: [] });
  const id = slugify(title);
  const problem = title && taken.includes(id) ? "A page with that address exists." : null;
  const create = () => {
    const props: Record<string, unknown> = view === "os.text" ? { text: "" } : { api: binding.api, collection: binding.collection, ...(binding.fields.length > 0 ? { fields: binding.fields } : {}) };
    const ops: LayoutOp[] = [{ op: "add", parent: "page", node: { id, title: title.trim(), source: "config", sections: [{ id: "main", kind: "section", component: view, props }] } }];
    if (space) ops.push({ op: "add", parent: spaceAddress(space), node: { id, label: title.trim(), page: id } });
    onCreate(ops, id);
    onClose();
  };
  return (
    <Dialog
      open
      wide
      onClose={onClose}
      title="New page"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!title.trim() || problem !== null || (view !== "os.text" && (!binding.api || !binding.collection))} onClick={create}>
            Create page
          </Button>
        </>
      }
    >
      <div className="bd-stack">
        <div className="bd-row">
          <Field label="Title" error={problem} hint={title ? `At ${`/p/${id}`}` : undefined}>
            {(fid) => <Input id={fid} autoFocus value={title} placeholder="Open requests" onChange={(e) => setTitle(e.target.value)} />}
          </Field>
          <Field label="Show in space">
            {(fid) => <Select id={fid} value={space} onChange={setSpace} options={[{ value: "", label: "No sidebar entry" }, ...spaces.map((s) => ({ value: s.id, label: s.title ?? s.id }))]} />}
          </Field>
          <Field label="View">{(fid) => <Select id={fid} value={view} onChange={(v) => setView(v as NoCodeView)} options={NOCODE_VIEWS.map((v) => ({ value: v, label: VIEW_TITLES[v] }))} />}</Field>
        </div>
        {view !== "os.text" ? <Binding api={binding.api} collection={binding.collection} fields={binding.fields} onChange={(p) => setBinding((b) => ({ ...b, ...p }))} /> : null}
      </div>
    </Dialog>
  );
}

export { pageAddress };
