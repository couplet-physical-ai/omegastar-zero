import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";

import { ApiError } from "../../api/client";
import { usePlatform } from "../../platform/nav";
import { navigate } from "../../platform/PlatformRoutes";
import { archiveApi, createApi, getApi, listApis, updateApi, validateApi } from "../../platform/api";
import { openapiFor, typesFor } from "../../platform/typegen";
import { pathFields } from "../../platform/formErrors";
import { FIELD_TYPES, type ApiDetail, type ApiSpec, type FieldKind, type FieldSchema, type Layout, type LayoutNode, type Rules, type SpecIssue, type TableChange } from "../../platform/types";
import { useAsync } from "../../platform/useAsync";
import { forgetSpecs } from "../../platform/views/sections";
import {
  Button,
  Checkbox,
  Dialog,
  EmptyState,
  FieldGroup,
  fieldAria,
  FormDialog,
  FormStatus,
  type FormRules,
  formKey,
  IconButton,
  Input,
  Select,
  SelectField,
  Spinner,
  Tabs,
  TextAreaField,
  TextField,
  useForm,
  useToast,
} from "../../ui";
import { DRAFT_KEY, PurgeApiDialog, StatusWord } from "./ApisTab";
import { routePath } from "./route";
import { apiFields, apiTitle } from "./rules";
import {
  addField,
  canSearch,
  defaultText,
  dropsFor,
  isUnique,
  localIssues,
  newSpec,
  parseDefault,
  parseList,
  removeField,
  renameField,
  setField,
  setFieldType,
  setImmutable,
  setSearch,
  setUnique,
  stripFrom,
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

const numberOrNone = (text: string): number | undefined => (text === "" || !Number.isFinite(Number(text)) ? undefined : Number(text));

function withMax(f: FieldSchema, text: string): FieldSchema {
  const next = { ...f };
  const n = numberOrNone(text);
  if (n === undefined) delete next.max;
  else next.max = n;
  return next;
}

function OptionsCell({ f, onChange, apis }: { f: FieldSchema; onChange: (f: FieldSchema) => void; apis: string[] }) {
  switch (f.type) {
    case "enum":
      return <Input aria-label="Values" placeholder="open, done" value={(f.values ?? []).join(", ")} onChange={(e) => onChange({ ...f, values: parseList(e.target.value) })} />;
    case "ref":
      return (
        <Select
          aria-label="Points at"
          value={f.to ?? ""}
          onChange={(to) => onChange({ ...f, to })}
          options={[{ value: "", label: "Pick an API" }, ...apis.map((a) => ({ value: a, label: a }))]}
        />
      );
    case "array":
      return (
        <Select
          aria-label="Item type"
          value={f.items?.type ?? "string"}
          onChange={(t) => onChange({ ...f, items: { type: t as FieldKind["type"] } })}
          options={FIELD_TYPES.filter((t) => t !== "array" && t !== "json").map((t) => ({ value: t, label: `list of ${t}` }))}
        />
      );
    case "string":
      return (
        <div className="bd-pair">
          <Input aria-label="Max length" type="number" min={1} placeholder="max" value={f.max ?? ""} onChange={(e) => onChange(withMax(f, e.target.value))} />
          <Input
            aria-label="Auto number"
            title="Numbered by the server, e.g. T-{n}"
            placeholder="T-{n}"
            value={f.sequence?.format ?? ""}
            onChange={(e) => {
              const next = { ...f };
              if (e.target.value.includes("{n}")) next.sequence = { format: e.target.value, pad: f.sequence?.pad ?? 4 };
              else delete next.sequence;
              onChange(next);
            }}
          />
        </div>
      );
    case "text":
      return <Input aria-label="Max length" type="number" min={1} placeholder="max length" value={f.max ?? ""} onChange={(e) => onChange(withMax(f, e.target.value))} />;
    case "integer":
    case "number":
      return (
        <div className="bd-pair">
          <Input
            aria-label="Minimum"
            type="number"
            placeholder="min"
            value={f.min ?? ""}
            onChange={(e) => {
              const next = { ...f };
              const n = numberOrNone(e.target.value);
              if (n === undefined) delete next.min;
              else next.min = n;
              onChange(next);
            }}
          />
          <Input aria-label="Maximum" type="number" placeholder="max" value={f.max ?? ""} onChange={(e) => onChange(withMax(f, e.target.value))} />
        </div>
      );
    default:
      return <span className="pf-muted">—</span>;
  }
}

/** A field's flag box. Its column header names it in the table; when the fields stack as cards the word shows beside the box and the whole word is the target. */
function FlagBox({ word, children }: { word: string; children: ReactNode }) {
  return (
    <label className="bd-flag__box">
      {children}
      <span className="bd-flag__word" aria-hidden="true">
        {word}
      </span>
    </label>
  );
}

function FieldsEditor({ spec, onChange, apis, stored }: { spec: ApiSpec; onChange: (s: ApiSpec) => void; apis: string[]; stored: ReadonlySet<string> }) {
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
            <th scope="col" className="bd-flag">Search</th>
            <th scope="col" className="bd-flag" title="Never changes once set">Locked</th>
            <th scope="col" aria-label="Remove" />
          </tr>
        </thead>
        <tbody>
          {Object.entries(spec.fields).map(([name, f]) => (
            <tr key={name}>
              <td className="ui-cell--lead">
                <NameInput label="Field name" value={name} onCommit={(to) => onChange(renameField(spec, name, to, stored))} />
                {f.from ? <span className="pf-muted pf-small bd-from">was {f.from}</span> : null}
              </td>
              <td data-label="Type">
                <Select aria-label={`${name} type`} value={f.type} onChange={(t) => onChange(setField(spec, name, setFieldType(f, t as FieldSchema["type"])))} options={FIELD_TYPES.map((t) => ({ value: t, label: t }))} />
              </td>
              <td data-label="Options">
                <OptionsCell f={f} apis={apis} onChange={(nf) => onChange(setField(spec, name, nf))} />
              </td>
              <td data-label="Default">
                <Input
                  aria-label={`${name} default`}
                  value={defaultText(f)}
                  placeholder={f.type === "person" ? "$actor" : f.type === "date" ? "$today" : f.type === "datetime" ? "$now" : ""}
                  onChange={(e) => onChange(setField(spec, name, parseDefault(f, e.target.value)))}
                />
              </td>
              <td className="bd-flag">
                <FlagBox word="Required">
                  <input
                    type="checkbox"
                    aria-label={`${name} required`}
                    checked={f.required === true}
                    onChange={(e) => {
                      const next = { ...f };
                      if (e.target.checked) next.required = true;
                      else delete next.required;
                      onChange(setField(spec, name, next));
                    }}
                  />
                </FlagBox>
              </td>
              <td className="bd-flag">
                <FlagBox word="Unique">
                  <input type="checkbox" aria-label={`${name} unique`} disabled={f.type === "json" || f.type === "array"} checked={isUnique(spec, name)} onChange={(e) => onChange(setUnique(spec, name, e.target.checked))} />
                </FlagBox>
              </td>
              <td className="bd-flag">
                <FlagBox word="Search">
                  <input type="checkbox" aria-label={`${name} search`} disabled={!canSearch(f)} checked={(spec.search ?? []).includes(name)} onChange={(e) => onChange(setSearch(spec, name, e.target.checked))} />
                </FlagBox>
              </td>
              <td className="bd-flag">
                <FlagBox word="Locked">
                  <input type="checkbox" aria-label={`${name} locked`} checked={(spec.rules?.immutable ?? []).includes(name)} onChange={(e) => onChange(setImmutable(spec, name, e.target.checked))} />
                </FlagBox>
              </td>
              <td className="bd-fields__remove">
                <IconButton icon="trash" label={`Remove ${name}`} size="sm" onClick={() => onChange(removeField(spec, name))} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <Button size="sm" icon="plus" onClick={() => onChange(addField(spec).spec)}>
        Add field
      </Button>
    </div>
  );
}

export function describeChange(c: TableChange): string {
  switch (c.op) {
    case "create_table":
      return "Create the table";
    case "add_column":
      return `Add ${c.field} (${c.column_type})`;
    case "rename_column":
      return `Rename ${c.from} to ${c.to}`;
    case "drop_column":
      return `Delete ${c.field} and its data`;
    case "create_unique":
      return `Make ${c.fields.join(" + ")} unique`;
    case "drop_unique":
      return `Drop the unique key ${c.name}`;
    default:
      return "Change the table";
  }
}

function Preview({ slug, spec, issues, changes }: { slug: string; spec: ApiSpec; issues: string[]; changes: TableChange[] | null }) {
  const [tab, setTab] = useState("ts");
  const text = useMemo(() => (tab === "ts" ? typesFor(slug, spec) : tab === "openapi" ? JSON.stringify(openapiFor(slug, spec), null, 2) : JSON.stringify(spec, null, 2)), [slug, spec, tab]);
  return (
    <aside className="bd-preview" aria-label="Preview">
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
      ) : changes && changes.length > 0 ? (
        <div className="bd-stack bd-changes-list">
          <span className="bd-label">Saving will</span>
          <ul className="bd-issues">
            {changes.map((c) => (
              <li key={JSON.stringify(c)}>{describeChange(c)}</li>
            ))}
          </ul>
        </div>
      ) : null}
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
      <pre className="bd-code-block">{text}</pre>
    </aside>
  );
}

const LIST = new Intl.ListFormat("en", { type: "conjunction" });

/** Whether a section, or one inside it, shows records of the API `slug` (its `api` prop). */
const showsApi = (section: LayoutNode, slug: string): boolean => section.props?.api === slug || (section.children ?? []).some((child) => showsApi(child, slug));

/** The titles of the layout's pages with a section that shows records of the API `slug`. */
export function pagesShowing(layout: Layout, slug: string): string[] {
  return Object.values(layout.pages)
    .filter((page) => (page.sections ?? []).some((section) => showsApi(section, slug)))
    .map((page) => page.title ?? page.label ?? page.id);
}

/** Archiving takes a live API's endpoints away, so it asks first and says what stops and what stays. */
function ArchiveApiDialog({ slug, title, onClose, onArchived }: { slug: string; title: string; onClose: () => void; onArchived: () => void }) {
  const { layout } = usePlatform();
  const pages = pagesShowing(layout, slug);
  const form = useForm({
    formKey: null,
    initial: {},
    onSubmit: () => archiveApi(slug),
    onSuccess: () => {
      forgetSpecs();
      onArchived();
    },
  });
  return (
    <FormDialog danger form={form} title={`Archive ${title}?`} description="Its records are kept. Save it again to restore it, with its records as they were." submit="Archive API" onClose={onClose}>
      <span className="bd-label">What stops</span>
      <ul className="bd-issues" aria-label="What stops">
        <li>
          The record routes at <code className="bd-code">/api/v1/x/{slug}</code>
        </li>
        <li>Its agent tools and CLI commands</li>
        <li>{pages.length > 0 ? `${pages.length === 1 ? "The page" : "The pages"} ${LIST.format(pages)}, and plugin pages that need its records` : "Plugin pages that need its records"}</li>
      </ul>
    </FormDialog>
  );
}

function readDraft(slug: string): ApiSpec | null {
  try {
    const d = JSON.parse(sessionStorage.getItem(DRAFT_KEY) ?? "null") as { title?: string; slug?: string } | null;
    return d?.slug === slug ? newSpec(d.title ?? slug) : null;
  } catch {
    return null;
  }
}

/** The server's verdict on the draft, asked half a second after the last edit. */
function useServerCheck(slug: string, spec: ApiSpec, drop: string[], enabled: boolean) {
  const [result, setResult] = useState<{ key: string; issues: SpecIssue[]; changes: TableChange[] } | null>(null);
  const key = JSON.stringify([slug, spec, drop]);
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    const timer = setTimeout(() => {
      validateApi(slug, spec, drop).then(
        (v) => live && setResult({ key, issues: v.issues, changes: v.changes }),
        () => live && setResult(null),
      );
    }, 500);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [key, enabled, slug, spec, drop]);
  return result?.key === key ? result : null;
}

interface SpecValues {
  title: string;
  description: string;
  titleField: string;
  fields: Record<string, FieldSchema>;
  search: string[];
  rules: Rules;
}

const toValues = (spec: ApiSpec): SpecValues => ({
  title: spec.title,
  description: spec.description ?? "",
  titleField: spec.title_field ?? "",
  fields: spec.fields,
  search: spec.search ?? [],
  rules: spec.rules ?? {},
});

function toSpec(values: SpecValues): ApiSpec {
  const spec: ApiSpec = { title: values.title, description: values.description, fields: values.fields, search: values.search, rules: values.rules };
  if (values.titleField) spec.title_field = values.titleField;
  return spec;
}

const SPEC_RULES: FormRules<SpecValues> = { title: apiTitle, fields: apiFields };

/** Where a spec path the server names lands: the title fields, or the field list, which holds search and rules too. */
function specField(path: string): string | null {
  if (path === "title" || path === "description") return path;
  if (path === "title_field") return "titleField";
  return /^(fields|search|rules)\b/.test(path) ? "fields" : null;
}

function Editor({ slug, initial }: { slug: string; initial: ApiDetail | ApiSpec }) {
  const toast = useToast();
  const saved0 = "spec" in initial ? initial : null;
  const [detail, setDetail] = useState<ApiDetail | null>(saved0);
  const [confirm, setConfirm] = useState(false);
  const loadApis = useCallback(() => listApis(), []);
  const apis = (useAsync("apis", loadApis).data ?? []).map((a) => a.slug);
  const stored = useMemo(() => new Set(detail ? Object.keys(detail.spec.fields) : []), [detail]);
  const form = useForm({
    formKey: formKey("builder", "api", slug),
    initial: toValues(saved0 ? stripFrom(saved0.spec) : (initial as ApiSpec)),
    rules: SPEC_RULES,
    onSubmit: async (values: SpecValues) => {
      const next = toSpec(values);
      try {
        return detail ? await updateApi(slug, next, detail.revision, dropsFor(next, stored)) : await createApi(slug, next);
      } catch (error) {
        throw pathFields(error, specField);
      }
    },
    onSuccess: (out) => {
      setDetail(out.api);
      form.reset(toValues(stripFrom(out.api.spec)));
      forgetSpecs();
      sessionStorage.removeItem(DRAFT_KEY);
      toast({ message: `Saved ${out.api.spec.title}`, hint: `Revision ${out.api.revision}`, tone: "ok" });
    },
  });
  const spec = useMemo(() => toSpec(form.values), [form.values]);
  const dirty = detail === null || form.dirty;
  const drop = useMemo(() => dropsFor(spec, stored), [spec, stored]);
  const local = localIssues(slug, spec);
  const check = useServerCheck(slug, spec, drop, dirty && local.length === 0);
  const issues = [...local, ...(check?.issues ?? []).map((i) => `${i.path}: ${i.reason}`)];
  const edit = (next: ApiSpec) => form.patch(toValues(next));
  const save = () => {
    if (!form.check()) return;
    if (drop.length > 0) setConfirm(true);
    else void form.submit();
  };
  const [archiving, setArchiving] = useState(false);
  const [purging, setPurging] = useState(false);
  const titleOptions = Object.keys(spec.fields);
  return (
    <div className="bd-editor">
      <form
        {...form.formProps}
        className="bd-editor__main"
        aria-label={`API ${slug}`}
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <div className="bd-editor__head">
          <Button variant="ghost" size="sm" icon="arrowLeft" onClick={() => navigate(routePath({ tab: "apis" }))}>
            APIs
          </Button>
          <code className="bd-code">/api/v1/x/{slug}</code>
          {detail ? <StatusWord status={detail.status} /> : null}
          <span className="pf-muted pf-small">{detail ? `rev ${detail.revision}` : "not saved yet"}</span>
          <span className="bd-spacer" />
          {detail && !dirty ? (
            <Button icon="database" onClick={() => navigate(routePath({ tab: "apis", api: slug, records: true }))}>
              Records
            </Button>
          ) : null}
          {detail?.status === "live" ? (
            <Button variant="ghost" onClick={() => setArchiving(true)}>
              Archive
            </Button>
          ) : null}
          {detail?.status === "archived" ? (
            <Button variant="danger" onClick={() => setPurging(true)}>
              Purge
            </Button>
          ) : null}
          <Button variant="primary" busy={form.submitting} disabled={!dirty && detail?.status !== "archived"} onClick={save}>
            {detail?.status === "archived" && !dirty ? "Restore" : "Save"}
          </Button>
        </div>
        <FormStatus form={form} />
        <section className="bd-section bd-section--first">
          <div className="bd-row">
            <TextField form={form} name="title" label="Title" />
            <SelectField
              form={form}
              name="titleField"
              label="Title field"
              hint="Shown as a record's name in lists and pickers."
              options={[{ value: "", label: "None" }, ...titleOptions.map((f) => ({ value: f, label: f }))]}
            />
          </div>
          <TextAreaField form={form} name="description" label="Description" rows={2} />
        </section>
        <section className="bd-section">
          {/* The table's controls are parts of the one field list, so its legend says Required or Optional for them. */}
          <FieldGroup form={form} name="fields" label="Fields" className="bd-group">
            {(field) => (
              <div id={field.id} tabIndex={-1} aria-label="Fields" aria-invalid={field.error ? true : undefined} aria-describedby={field.describedBy}>
                <FieldsEditor spec={spec} onChange={edit} apis={apis.filter((a) => a !== slug).concat(slug)} stored={stored} />
              </div>
            )}
          </FieldGroup>
        </section>
        <section className="bd-section">
          <FieldGroup form={form} name="rules" label="Rules" className="bd-group">
            {(field) => (
              <div className="bd-rules">
                <Checkbox
                  label="Append only (no updates or deletes)"
                  checked={spec.rules?.append_only === true}
                  onChange={(on) => form.set("rules", { ...spec.rules, append_only: on })}
                  id={field.id}
                  {...fieldAria(field)}
                />
                <Checkbox label="No deletes" checked={spec.rules?.no_delete === true} onChange={(on) => form.set("rules", { ...spec.rules, no_delete: on })} />
              </div>
            )}
          </FieldGroup>
        </section>
      </form>
      <Preview slug={slug} spec={spec} issues={issues} changes={check?.changes ?? null} />
      {archiving && detail ? (
        <ArchiveApiDialog
          slug={slug}
          title={detail.spec.title}
          onClose={() => setArchiving(false)}
          onArchived={() => {
            setArchiving(false);
            toast({ message: `Archived ${detail.spec.title}`, hint: "Its records are kept. Save it again to restore it.", tone: "ok" });
            navigate(routePath({ tab: "apis" }));
          }}
        />
      ) : null}
      {purging && detail ? (
        <PurgeApiDialog
          api={detail}
          onClose={() => setPurging(false)}
          onPurged={() => {
            toast({ message: `Purged ${detail.spec.title}`, tone: "ok" });
            navigate(routePath({ tab: "apis" }));
          }}
        />
      ) : null}
      {confirm ? (
        <Dialog
          open
          onClose={() => setConfirm(false)}
          title="Delete stored data?"
          footer={
            <>
              <Button onClick={() => setConfirm(false)}>Cancel</Button>
              <Button
                variant="danger"
                busy={form.submitting}
                onClick={() => {
                  setConfirm(false);
                  void form.submit();
                }}
              >
                Delete and save
              </Button>
            </>
          }
        >
          <p>
            Saving removes {drop.join(", ")} and deletes {drop.length === 1 ? "its" : "their"} values in every record. This cannot be undone.
          </p>
        </Dialog>
      ) : null}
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
  if (detail.error) {
    return (
      <EmptyState
        title={`Could not load ${slug}`}
        body={errorText(detail.error)}
        action={
          <>
            <Button onClick={detail.refresh}>Try again</Button>
            <Button variant="ghost" onClick={() => navigate(routePath({ tab: "apis" }))}>
              Back to APIs
            </Button>
          </>
        }
      />
    );
  }
  if (detail.loading) return <Spinner />;
  const initial = detail.data ?? readDraft(slug);
  if (!initial) return <EmptyState title={`No API ${slug}`} />;
  return <Editor key={slug} slug={slug} initial={initial} />;
}
