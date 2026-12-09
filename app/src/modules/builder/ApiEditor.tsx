import { useCallback, useMemo, useState } from "react";

import { ApiError } from "../../api/client";
import { navigate } from "../../platform/PlatformRoutes";
import { archiveApi, getApi, saveApi, validateApi } from "../../platform/api";
import { openapiFor, typesFor } from "../../platform/typegen";
import { FIELD_TYPES, type ApiDetail, type ApiSpec, type ApiStatus, type Collection, type FieldSchema, type SpecIssue } from "../../platform/types";
import { useAsync } from "../../platform/useAsync";
import { forgetSpecs } from "../../platform/views/sections";
import { Button, Checkbox, EmptyState, Field, IconButton, Input, Select, Spinner, Tabs, Textarea, useToast } from "../../ui";
import { DRAFT_KEY, StatusWord } from "./ApisTab";
import { AudiencePicker } from "./AudiencePicker";
import { routePath } from "./route";
import {
  addCollection,
  addField,
  defaultText,
  isUnique,
  localIssues,
  newSpec,
  parseDefault,
  parseList,
  removeCollection,
  removeField,
  renameCollection,
  renameField,
  setField,
  setFieldType,
  setFilter,
  setImmutable,
  setSearch,
  setUnique,
  updateCollection,
} from "./specEdit";

const errorText = (e: unknown) => (e instanceof ApiError ? [e.message, e.hint].filter(Boolean).join(" — ") : String(e));

/** A name input that only commits on blur or Enter, so a half-typed rename never collides. */
function NameInput({ value, onCommit, label }: { value: string; onCommit: (v: string) => void; label: string }) {
  const [text, setText] = useState(value);
  const [seen, setSeen] = useState(value);
  if (seen !== value) {
    setSeen(value);
    setText(value);
  }
  const commit = () => {
    const v = text.trim();
    if (v && v !== value) onCommit(v);
    else setText(value);
  };
  return (
    <Input
      aria-label={label}
      mono
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit();
      }}
    />
  );
}

function OptionsCell({ f, onChange, collections }: { f: FieldSchema; onChange: (f: FieldSchema) => void; collections: string[] }) {
  if (f.type === "enum") {
    return <Input aria-label="Values" placeholder="open, done" value={(f.values ?? []).join(", ")} onChange={(e) => onChange({ ...f, values: parseList(e.target.value) })} />;
  }
  if (f.type === "ref") {
    return (
      <Select
        aria-label="Points at"
        value={f.to ?? ""}
        onChange={(to) => onChange({ ...f, to })}
        options={[{ value: "", label: "Pick a collection" }, ...collections.map((c) => ({ value: `collection:${c}`, label: c }))]}
      />
    );
  }
  if (f.type === "string" || f.type === "text") {
    return (
      <Input
        aria-label="Max length"
        type="number"
        min={1}
        placeholder="max length"
        value={f.max ?? ""}
        onChange={(e) => {
          const next = { ...f };
          if (e.target.value === "") delete next.max;
          else next.max = Number(e.target.value);
          onChange(next);
        }}
      />
    );
  }
  return <span className="pf-muted">—</span>;
}

function FieldsEditor({ c, onChange, collections }: { c: Collection; onChange: (c: Collection) => void; collections: string[] }) {
  return (
    <div className="bd-fields">
      <table className="ui-table bd-fields__table">
        <thead>
          <tr>
            <th scope="col">Field</th>
            <th scope="col">Type</th>
            <th scope="col">Options</th>
            <th scope="col">Default</th>
            <th scope="col" className="bd-flag">Required</th>
            <th scope="col" className="bd-flag">Unique</th>
            <th scope="col" className="bd-flag">Filter</th>
            <th scope="col" className="bd-flag">Search</th>
            <th scope="col" className="bd-flag">Locked</th>
            <th scope="col" aria-label="Remove" />
          </tr>
        </thead>
        <tbody>
          {Object.entries(c.fields).map(([name, f]) => (
            <tr key={name}>
              <td>
                <NameInput label="Field name" value={name} onCommit={(to) => onChange(renameField(c, name, to))} />
              </td>
              <td>
                <Select aria-label={`${name} type`} value={f.type} onChange={(t) => onChange(setField(c, name, setFieldType(f, t as FieldSchema["type"])))} options={FIELD_TYPES.map((t) => ({ value: t, label: t }))} />
              </td>
              <td>
                <OptionsCell f={f} collections={collections} onChange={(nf) => onChange(setField(c, name, nf))} />
              </td>
              <td>
                <Input aria-label={`${name} default`} value={defaultText(f)} placeholder={f.type === "person" ? "$actor" : f.type === "date" ? "$today" : ""} onChange={(e) => onChange(setField(c, name, parseDefault(f, e.target.value)))} />
              </td>
              <td className="bd-flag">
                <input type="checkbox" aria-label={`${name} required`} checked={f.required === true} onChange={(e) => onChange(setField(c, name, { ...f, required: e.target.checked || undefined }))} />
              </td>
              <td className="bd-flag">
                <input type="checkbox" aria-label={`${name} unique`} checked={isUnique(c, name)} onChange={(e) => onChange(setUnique(c, name, e.target.checked))} />
              </td>
              <td className="bd-flag">
                <input type="checkbox" aria-label={`${name} filter`} checked={(c.filters ?? []).includes(name)} onChange={(e) => onChange(setFilter(c, name, e.target.checked))} />
              </td>
              <td className="bd-flag">
                <input type="checkbox" aria-label={`${name} search`} checked={(c.search ?? []).includes(name)} onChange={(e) => onChange(setSearch(c, name, e.target.checked))} />
              </td>
              <td className="bd-flag">
                <input type="checkbox" aria-label={`${name} immutable`} title="Never changes once set" checked={(c.rules?.immutable ?? []).includes(name)} onChange={(e) => onChange(setImmutable(c, name, e.target.checked))} />
              </td>
              <td>
                <IconButton icon="trash" label={`Remove ${name}`} size="sm" onClick={() => onChange(removeField(c, name))} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <Button size="sm" icon="plus" onClick={() => onChange(addField(c).collection)}>
        Add field
      </Button>
    </div>
  );
}

function CollectionEditor({ name, c, spec, onSpec, onRename, saved }: { name: string; c: Collection; spec: ApiSpec; onSpec: (s: ApiSpec) => void; onRename: (to: string) => void; saved: boolean }) {
  const set = (next: Collection) => onSpec(updateCollection(spec, name, () => next));
  const fieldNames = Object.keys(c.fields);
  return (
    <div className="bd-stack">
      <div className="bd-row">
        <Field label="Name">{() => <NameInput label="Collection name" value={name} onCommit={onRename} />}</Field>
        <Field label="Title">{(id) => <Input id={id} value={c.title} onChange={(e) => set({ ...c, title: e.target.value })} />}</Field>
        <Field label="Title field">
          {(id) => (
            <Select
              id={id}
              value={c.title_field ?? ""}
              onChange={(v) => {
                const next = { ...c };
                if (v) next.title_field = v;
                else delete next.title_field;
                set(next);
              }}
              options={[{ value: "", label: "None" }, ...fieldNames.map((f) => ({ value: f, label: f }))]}
            />
          )}
        </Field>
      </div>
      <FieldsEditor c={c} onChange={set} collections={Object.keys(spec.collections)} />
      <div className="bd-rules">
        <span className="bd-label">Rules</span>
        <Checkbox label="Append only (no updates or deletes)" checked={c.rules?.append_only === true} onChange={(on) => set({ ...c, rules: { ...c.rules, append_only: on } })} />
        <Checkbox label="No deletes" checked={c.rules?.no_delete === true} onChange={(on) => set({ ...c, rules: { ...c.rules, no_delete: on } })} />
      </div>
      <div className="bd-row bd-row--end">
        {saved ? (
          <Button icon="database" onClick={() => navigate(routePath({ tab: "apis", api: spec.slug, records: name }))}>
            Browse records
          </Button>
        ) : null}
        <Button variant="danger" icon="trash" disabled={Object.keys(spec.collections).length <= 1} onClick={() => onSpec(removeCollection(spec, name))}>
          Remove collection
        </Button>
      </div>
    </div>
  );
}

function Preview({ spec, issues }: { spec: ApiSpec; issues: string[] }) {
  const [tab, setTab] = useState("ts");
  const text = useMemo(() => (tab === "ts" ? typesFor(spec) : tab === "openapi" ? JSON.stringify(openapiFor(spec), null, 2) : JSON.stringify(spec, null, 2)), [spec, tab]);
  return (
    <aside className="bd-preview" aria-label="Preview">
      <Tabs
        label="Preview"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: "ts", label: "TypeScript" },
          { id: "openapi", label: "OpenAPI" },
          { id: "spec", label: "Spec" },
        ]}
      />
      {issues.length > 0 ? (
        <ul className="bd-issues">
          {issues.map((i) => (
            <li key={i}>
              <span className="ui-status ui-tone--warn">
                <span className="ui-dot" aria-hidden="true" />
              </span>
              {i}
            </li>
          ))}
        </ul>
      ) : null}
      <pre className="bd-code-block">{text}</pre>
    </aside>
  );
}

function readDraft(slug: string): ApiSpec | null {
  try {
    const d = JSON.parse(sessionStorage.getItem(DRAFT_KEY) ?? "null") as { title?: string; slug?: string } | null;
    return d?.slug === slug ? newSpec(d.title ?? slug, slug) : null;
  } catch {
    return null;
  }
}

function Editor({ initial, revision }: { initial: ApiSpec; revision: number | null }) {
  const toast = useToast();
  const [spec, setSpec] = useState(initial);
  const [rev, setRev] = useState(revision);
  const [active, setActive] = useState(Object.keys(initial.collections)[0] ?? "");
  const [serverIssues, setServerIssues] = useState<SpecIssue[]>([]);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(revision === null);
  const edit = (next: ApiSpec) => {
    setSpec(next);
    setDirty(true);
  };
  const issues = [...localIssues(spec), ...serverIssues.map((i) => `${i.path}: ${i.message}`)];
  const current = spec.collections[active] ? active : (Object.keys(spec.collections)[0] ?? "");
  const collection = spec.collections[current];
  const save = async () => {
    setBusy(true);
    try {
      const check = await validateApi(spec).catch(() => null);
      if (check && !check.ok) {
        setServerIssues(check.errors);
        toast({ message: "The spec has problems", hint: check.errors[0]?.message, tone: "error" });
        return;
      }
      setServerIssues([]);
      const out = await saveApi(spec);
      setSpec(out.spec);
      setRev(out.revision);
      setDirty(false);
      forgetSpecs();
      sessionStorage.removeItem(DRAFT_KEY);
      toast({ message: `Saved ${out.spec.title}`, hint: `Revision ${out.revision}`, tone: "ok" });
    } catch (e) {
      toast({ message: "Could not save", hint: errorText(e), tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  const archive = async () => {
    try {
      await archiveApi(spec.slug);
      forgetSpecs();
      toast({ message: `Archived ${spec.title}`, tone: "ok" });
      navigate(routePath({ tab: "apis" }));
    } catch (e) {
      toast({ message: "Could not archive", hint: errorText(e), tone: "error" });
    }
  };
  return (
    <div className="bd-editor">
      <div className="bd-editor__main">
        <div className="bd-editor__head">
          <Button variant="ghost" size="sm" icon="arrowLeft" onClick={() => navigate(routePath({ tab: "apis" }))}>
            APIs
          </Button>
          <code className="bd-code">/api/v1/x/{spec.slug}</code>
          <StatusWord status={spec.status} />
          {rev !== null ? <span className="pf-muted pf-small">rev {rev}</span> : <span className="pf-muted pf-small">not saved yet</span>}
          <span className="bd-spacer" />
          {rev !== null ? (
            <Button variant="ghost" onClick={archive}>
              Archive
            </Button>
          ) : null}
          <Button variant="primary" busy={busy} disabled={!dirty || localIssues(spec).length > 0} onClick={save}>
            Save
          </Button>
        </div>
        <section className="bd-section">
          <div className="bd-row">
            <Field label="Title">{(id) => <Input id={id} value={spec.title} onChange={(e) => edit({ ...spec, title: e.target.value })} />}</Field>
            <Field label="Status">
              {(id) => (
                <Select
                  id={id}
                  value={spec.status}
                  onChange={(v) => edit({ ...spec, status: v as ApiStatus })}
                  options={[
                    { value: "draft", label: "Draft (admins only)" },
                    { value: "live", label: "Live" },
                  ]}
                />
              )}
            </Field>
          </div>
          <Field label="Description">{(id) => <Textarea id={id} rows={2} value={spec.description ?? ""} onChange={(e) => edit({ ...spec, description: e.target.value })} />}</Field>
        </section>
        <section className="bd-section">
          <div className="bd-section__head">
            <h2>Collections</h2>
          </div>
          <div className="bd-collections">
            <Tabs label="Collections" value={current} onChange={setActive} tabs={Object.keys(spec.collections).map((n) => ({ id: n, label: n }))} />
            <Button
              size="sm"
              variant="ghost"
              icon="plus"
              onClick={() => {
                const out = addCollection(spec);
                edit(out.spec);
                setActive(out.name);
              }}
            >
              Collection
            </Button>
          </div>
          {collection ? (
            <CollectionEditor
              key={current}
              name={current}
              c={collection}
              spec={spec}
              onSpec={edit}
              saved={rev !== null && !dirty}
              onRename={(to) => {
                edit(renameCollection(spec, current, to));
                setActive(to);
              }}
            />
          ) : null}
        </section>
        <section className="bd-section">
          <div className="bd-section__head">
            <h2>Access</h2>
          </div>
          <div className="bd-row bd-row--top">
            <div className="bd-stack">
              <span className="bd-label">Who can read</span>
              <AudiencePicker value={spec.access?.read ?? { everyone: true, people: [], roles: [], groups: [] }} onChange={(read) => edit({ ...spec, access: { write: spec.access?.write ?? read, read } })} />
            </div>
            <div className="bd-stack">
              <span className="bd-label">Who can write</span>
              <AudiencePicker value={spec.access?.write ?? { everyone: true, people: [], roles: [], groups: [] }} onChange={(write) => edit({ ...spec, access: { read: spec.access?.read ?? write, write } })} />
            </div>
          </div>
        </section>
      </div>
      <Preview spec={spec} issues={issues} />
    </div>
  );
}

export function ApiEditor({ slug }: { slug: string }) {
  const load = useCallback(
    () =>
      getApi(slug).catch((e: unknown): ApiDetail | null => {
        if (e instanceof ApiError && e.status === 404 && readDraft(slug)) return null;
        throw e;
      }),
    [slug],
  );
  const detail = useAsync(`api:${slug}`, load);
  if (detail.error) return <EmptyState title={`Could not load ${slug}`} body={errorText(detail.error)} action={<Button onClick={() => navigate(routePath({ tab: "apis" }))}>Back to APIs</Button>} />;
  if (detail.loading) return <Spinner />;
  const draft = detail.data ? null : readDraft(slug);
  const initial = detail.data?.spec ?? draft;
  if (!initial) return <EmptyState title={`No API ${slug}`} />;
  return <Editor key={slug} initial={initial} revision={detail.data?.revision ?? null} />;
}
