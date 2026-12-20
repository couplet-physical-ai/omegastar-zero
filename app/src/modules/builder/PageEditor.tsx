import { useCallback, useState } from "react";

import { listApis } from "../../platform/api";
import { pageAddress, sectionAddress, spaceAddress } from "../../platform/layout";
import type { LayoutNode, LayoutOp } from "../../platform/types";
import { useAsync } from "../../platform/useAsync";
import { NOCODE_VIEWS, VIEW_TITLES, isNoCodeView, useApiSpec, type NoCodeView } from "../../platform/views/sections";
import {
  Button,
  Checkbox,
  EmptyState,
  FieldGroup,
  FieldMark,
  fieldAria,
  Field,
  FormDialog,
  FormField,
  type FormRules,
  formKey,
  IconButton,
  Input,
  Select,
  SelectField,
  Textarea,
  TextField,
  useForm,
} from "../../ui";
import { SettingCheck, SettingField, SettingGroup } from "./settings";
import { freshName, slugify } from "./specEdit";

type Push = (op: LayoutOp) => void;

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const names = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

function useApis() {
  const load = useCallback(() => listApis(), []);
  return useAsync("apis", load).data ?? [];
}

/** Text that commits on blur or Enter. */
function CommitInput({ value, onCommit, label, placeholder, id }: { value: string; onCommit: (v: string) => void; label: string; placeholder?: string; id?: string }) {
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
      id={id}
      aria-label={id ? undefined : label}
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

const apiOptions = (apis: ReturnType<typeof useApis>) => [
  { value: "", label: "Pick an API" },
  ...apis.filter((a) => a.status === "live").map((a) => ({ value: a.slug, label: a.spec.title })),
];

type Spec = NonNullable<ReturnType<typeof useApiSpec>["data"]>;

/** The checkboxes of an API's fields; none picked shows them all. `first` wires the first box to its form field. */
function FieldChecks({ spec, fields, onChange, first }: { spec: Spec; fields: string[]; onChange: (fields: string[]) => void; first?: Record<string, unknown> }) {
  return (
    <div className="bd-field-picks__list">
      {Object.keys(spec.fields).map((f, i) => (
        <Checkbox
          key={f}
          label={spec.fields[f]?.title ?? f}
          checked={fields.includes(f)}
          onChange={(on) => onChange(on ? [...fields, f] : fields.filter((x) => x !== f))}
          {...(i === 0 ? first : undefined)}
        />
      ))}
    </div>
  );
}

const fieldsLegend = (fields: string[]) => <>Fields {fields.length === 0 ? <span className="pf-muted">(all)</span> : null}</>;

/** Which fields of an API a view shows, as a setting of the view. */
function FieldPicks({ api, fields, onChange }: { api: string; fields: string[]; onChange: (fields: string[]) => void }) {
  const spec = useApiSpec(api || undefined).data;
  if (!spec) return null;
  return (
    <SettingGroup label={fieldsLegend(fields)} className="bd-field-picks">
      <FieldChecks spec={spec} fields={fields} onChange={onChange} />
    </SettingGroup>
  );
}

/** The API a view reads, and which of its fields it shows. */
export function Binding({ api, fields, onChange }: { api: string; fields: string[]; onChange: (p: { api?: string; fields?: string[] }) => void }) {
  const apis = useApis();
  return (
    <div className="bd-stack">
      <div className="bd-row">
        <SettingField label="API">{(id) => <Select id={id} value={api} onChange={(v) => onChange({ api: v, fields: [] })} options={apiOptions(apis)} />}</SettingField>
      </div>
      <FieldPicks api={api} fields={fields} onChange={(next) => onChange({ fields: next })} />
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
          <Binding api={str(p.api)} fields={names(p.fields)} onChange={setProps} />
          {view === "os.table" ? (
            <div className="bd-row bd-row--checks">
              <SettingCheck label="Create" checked={p.create !== false} onChange={(on) => setProps({ create: on })} />
              <SettingCheck label="Edit" checked={p.edit !== false} onChange={(on) => setProps({ edit: on })} />
              <SettingCheck label="Delete" checked={p.delete !== false} onChange={(on) => setProps({ delete: on })} />
              <label className="bd-inline">
                <span>
                  Rows per page
                  <FieldMark required={false} />
                </span>
                <Input type="number" min={1} max={200} className="bd-num" value={typeof p.pageSize === "number" ? p.pageSize : 25} onChange={(e) => setProps({ pageSize: Number(e.target.value) || 25 })} />
              </label>
            </div>
          ) : null}
          {view === "os.form" ? (
            <SettingField label="Button label">{(id) => <Input id={id} defaultValue={str(p.submitLabel)} placeholder="Create" onBlur={(e) => e.target.value !== str(p.submitLabel) && setProps({ submitLabel: e.target.value })} />}</SettingField>
          ) : null}
          {view === "os.record" ? (
            <SettingField label="Record id" hint="Leave empty to use the page's ?id= parameter, or write {{params.x}}.">
              {(id, describedBy) => (
                <Input id={id} mono aria-describedby={describedBy} defaultValue={str(p.id)} placeholder="{{params.id}}" onBlur={(e) => e.target.value !== str(p.id) && setProps({ id: e.target.value || null })} />
              )}
            </SettingField>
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
        <SettingField label="Title">{(id) => <CommitInput id={id} label="Page title" value={page.title ?? ""} onCommit={(title) => push({ op: "set", target: address, values: { title } })} />}</SettingField>
        <Field label="Address">{() => <code className="bd-code bd-addr">/p/{encodeURIComponent(page.id)}</code>}</Field>
      </div>
      {isPlugin ? (
        <EmptyState
          icon="box"
          title="Drawn by its plugin"
          body="A plugin's pages come from the plugin itself. Change them in Plugins: upload a new version, set who sees it, or turn it off."
        />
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

interface NewPageValues {
  title: string;
  space: string;
  view: NoCodeView;
  api: string;
  fields: string[];
}

/** A text view reads no API; every other view needs one. */
const newPageRules = (taken: readonly string[]): FormRules<NewPageValues> => ({
  title: { label: "Title", required: true, check: (value) => (taken.includes(slugify(String(value))) ? "A page with that address exists." : null) },
  api: { label: "API", required: (values) => values.view !== "os.text" },
});

/** The fields a new page's view shows, once its API is picked: a field of the form, under a legend. */
function NewPageFields({ api, fields, onChange }: { api: string; fields: string[]; onChange: (fields: string[]) => void }) {
  const spec = useApiSpec(api || undefined).data;
  if (!spec) return null;
  return (
    <FieldGroup name="fields" label={fieldsLegend(fields)} className="bd-field-picks">
      {(field) => <FieldChecks spec={spec} fields={fields} onChange={onChange} first={{ id: field.id, ...fieldAria(field) }} />}
    </FieldGroup>
  );
}

/** A new no-code page with one view, and optionally its entry in a space. */
export function NewPageDialog({ spaces, taken, onCreate, onClose }: { spaces: LayoutNode[]; taken: string[]; onCreate: (ops: LayoutOp[], id: string) => void; onClose: () => void }) {
  const apis = useApis();
  const form = useForm({
    formKey: formKey("builder", "layout", "new-page"),
    initial: { title: "", space: spaces[0]?.id ?? "", view: "os.table", api: "", fields: [] } as NewPageValues,
    rules: newPageRules(taken),
    onSubmit: (values: NewPageValues) => {
      const id = slugify(values.title);
      const title = values.title.trim();
      const props: Record<string, unknown> = values.view === "os.text" ? { text: "" } : { api: values.api, ...(values.fields.length > 0 ? { fields: values.fields } : {}) };
      const ops: LayoutOp[] = [{ op: "add", parent: "page", node: { id, title, source: "config", sections: [{ id: "main", kind: "section", component: values.view, props }] } }];
      if (values.space) ops.push({ op: "add", parent: spaceAddress(values.space), node: { id, label: title, page: id } });
      onCreate(ops, id);
    },
    onSuccess: onClose,
  });
  const { title, view, api, fields } = form.values;
  return (
    <FormDialog form={form} title="New page" submit="Create page" onClose={onClose} wide className="bd-stack">
      <div className="bd-row">
        <TextField name="title" label="Title" autoFocus placeholder="Open requests" hint={title.trim() ? `At /p/${slugify(title)}` : undefined} />
        <SelectField name="space" label="Show in space" options={[{ value: "", label: "No sidebar entry" }, ...spaces.map((s) => ({ value: s.id, label: s.title ?? s.id }))]} />
        <SelectField name="view" label="View" options={NOCODE_VIEWS.map((v) => ({ value: v, label: VIEW_TITLES[v] }))} />
      </div>
      {view !== "os.text" ? (
        <>
          <div className="bd-row">
            <FormField name="api" label="API">
              {(f) => (
                <Select
                  id={f.id}
                  name={f.name}
                  value={api}
                  onChange={(next) => form.patch({ api: next, fields: [] })}
                  onBlur={f.onBlur}
                  options={apiOptions(apis)}
                  {...fieldAria(f)}
                />
              )}
            </FormField>
          </div>
          <NewPageFields api={api} fields={fields} onChange={(next) => form.set("fields", next)} />
        </>
      ) : null}
    </FormDialog>
  );
}

export { pageAddress };
