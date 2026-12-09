// The no-code views a page section can be: a table, a create form or one record's details, each bound to a
// collection of a config API by its props (`api`, `collection`, `fields`, …).
import { useCallback } from "react";

import { ApiError } from "../../api/client";
import { EmptyState, Spinner, useToast } from "../../ui";
import { createRecord, getApi, getRecord } from "../api";
import { fieldLabel, formatCell } from "../fields";
import type { ApiSpec, Collection, LayoutNode } from "../types";
import { useAsync } from "../useAsync";
import { RecordForm } from "./RecordForm";
import { RecordTable } from "./RecordTable";

export const NOCODE_VIEWS = ["os.table", "os.form", "os.record", "os.text"] as const;
export type NoCodeView = (typeof NOCODE_VIEWS)[number];

export const VIEW_TITLES: Record<NoCodeView, string> = { "os.table": "Table", "os.form": "Form", "os.record": "Detail", "os.text": "Text" };

export const isNoCodeView = (c: string | undefined): c is NoCodeView => (NOCODE_VIEWS as readonly string[]).includes(c ?? "");

const specs = new Map<string, Promise<ApiSpec>>();

/** A config API's spec, fetched once per slug per window. */
export function loadSpec(slug: string): Promise<ApiSpec> {
  let p = specs.get(slug);
  if (!p) {
    p = getApi(slug).then((d) => d.spec);
    p.catch(() => specs.delete(slug));
    specs.set(slug, p);
  }
  return p;
}

/** Forgets cached specs, after the builder saved one. */
export const forgetSpecs = (): void => specs.clear();

export function useApiSpec(slug: string | undefined) {
  const load = useCallback(() => loadSpec(slug ?? ""), [slug]);
  return useAsync(slug ? `spec:${slug}` : null, load);
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const names = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined);
const errorText = (e: unknown) => (e instanceof ApiError ? [e.message, e.hint].filter(Boolean).join(" — ") : String(e));

/** `{{params.x}}` in a string prop, filled from the page's params. */
export function fill(text: string, params: Record<string, string>): string {
  return text.replace(/\{\{\s*params\.([a-zA-Z0-9_-]+)\s*\}\}/g, (_, k: string) => params[k] ?? "");
}

function Detail({ slug, name, collection, id, fields }: { slug: string; name: string; collection: Collection; id: string; fields?: string[] }) {
  const load = useCallback(() => getRecord(slug, name, id), [slug, name, id]);
  const rec = useAsync(id ? `${slug}/${name}/${id}` : null, load);
  if (!id) return <EmptyState title="No record picked" body="This view shows the record named by the page's id parameter." />;
  if (rec.error) return <EmptyState title="Could not load the record" body={errorText(rec.error)} />;
  if (!rec.data) return <Spinner />;
  const shown = fields && fields.length > 0 ? fields : Object.keys(collection.fields);
  return (
    <dl className="pf-detail">
      {shown.map((f) => (
        <div key={f} className="pf-detail__row">
          <dt>{fieldLabel(f, collection.fields[f])}</dt>
          <dd>{formatCell(collection.fields[f], rec.data?.[f]) || <span className="pf-muted">—</span>}</dd>
        </div>
      ))}
    </dl>
  );
}

function CreateForm({ slug, name, collection, fields, submitLabel }: { slug: string; name: string; collection: Collection; fields?: string[]; submitLabel?: string }) {
  const toast = useToast();
  return (
    <RecordForm
      collection={collection}
      record={null}
      fields={fields}
      submitLabel={submitLabel}
      onSubmit={async (values) => {
        await createRecord(slug, name, values);
        toast({ message: "Saved", tone: "ok" });
      }}
    />
  );
}

/** One no-code section, bound by its props. */
export function NoCodeSection({ node, params }: { node: LayoutNode; params: Record<string, string> }) {
  const props = node.props ?? {};
  const slug = str(props.api);
  const name = str(props.collection);
  const spec = useApiSpec(node.component === "os.text" ? undefined : slug);
  if (node.component === "os.text") return <p className="pf-text">{str(props.text) ?? ""}</p>;
  if (!slug || !name) return <EmptyState title="Not set up yet" body="Pick an API and a collection for this view in the builder." />;
  if (spec.error) return <EmptyState title={`Could not load the ${slug} API`} body={errorText(spec.error)} />;
  if (!spec.data) return <Spinner />;
  const collection = spec.data.collections[name];
  if (!collection) return <EmptyState title={`No collection ${name} in ${slug}`} />;
  const fields = names(props.fields);
  switch (node.component) {
    case "os.table":
      return (
        <RecordTable
          slug={slug}
          name={name}
          collection={collection}
          columns={fields}
          pageSize={typeof props.pageSize === "number" ? props.pageSize : undefined}
          create={props.create !== false}
          edit={props.edit !== false}
          remove={props.delete !== false}
        />
      );
    case "os.form":
      return <CreateForm slug={slug} name={name} collection={collection} fields={fields} submitLabel={str(props.submitLabel)} />;
    case "os.record":
      return <Detail slug={slug} name={name} collection={collection} id={fill(str(props.id) ?? "{{params.id}}", params)} fields={fields} />;
    default:
      return <EmptyState title={`Unknown view ${node.component ?? ""}`} />;
  }
}
