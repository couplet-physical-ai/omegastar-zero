import { ApiError } from "../../api/client";
import { navigate } from "../../platform/PlatformRoutes";
import { RecordTable } from "../../platform/views/RecordTable";
import { useApiSpec } from "../../platform/views/sections";
import { Button, EmptyState, Select, Spinner } from "../../ui";
import { routePath } from "./route";

const errorText = (e: unknown) => (e instanceof ApiError ? [e.message, e.hint].filter(Boolean).join(" — ") : String(e));

/** Every record of one collection of an API, with full create/edit/delete. */
export function RecordsView({ slug, name }: { slug: string; name: string }) {
  const spec = useApiSpec(slug);
  if (spec.error) return <EmptyState title={`Could not load ${slug}`} body={errorText(spec.error)} />;
  if (!spec.data) return <Spinner />;
  const collection = spec.data.collections[name];
  const names = Object.keys(spec.data.collections);
  return (
    <div className="bd-panel">
      <div className="bd-editor__head">
        <Button variant="ghost" size="sm" icon="arrowLeft" onClick={() => navigate(routePath({ tab: "apis", api: slug }))}>
          {spec.data.title}
        </Button>
        <Select
          aria-label="Collection"
          value={name}
          onChange={(n) => navigate(routePath({ tab: "apis", api: slug, records: n }))}
          options={names.map((n) => ({ value: n, label: spec.data?.collections[n]?.title || n }))}
        />
        <code className="bd-code">
          /api/v1/x/{slug}/{name}
        </code>
      </div>
      {collection ? (
        <RecordTable key={`${slug}/${name}`} slug={slug} name={name} collection={collection} columns={Object.keys(collection.fields).slice(0, 8)} />
      ) : (
        <EmptyState title={`No collection ${name} in ${slug}`} />
      )}
    </div>
  );
}
