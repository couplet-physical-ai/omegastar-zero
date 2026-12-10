import { ApiError } from "../../api/client";
import { navigate } from "../../platform/PlatformRoutes";
import { RecordTable } from "../../platform/views/RecordTable";
import { defaultColumns } from "../../platform/query";
import { useApiSpec } from "../../platform/views/sections";
import { Button, EmptyState, Spinner } from "../../ui";
import { routePath } from "./route";

const errorText = (e: unknown) => (e instanceof ApiError ? [e.message, e.hint].filter(Boolean).join(" — ") : String(e));

/** Every record of one API, with filters, sort, paging, create/edit and batch delete. */
export function RecordsView({ slug }: { slug: string }) {
  const spec = useApiSpec(slug);
  if (spec.error) return <EmptyState title={`Could not load ${slug}`} body={errorText(spec.error)} />;
  if (!spec.data) return <Spinner />;
  return (
    <div className="bd-panel">
      <div className="bd-editor__head">
        <Button variant="ghost" size="sm" icon="arrowLeft" onClick={() => navigate(routePath({ tab: "apis", api: slug }))}>
          {spec.data.title}
        </Button>
        <code className="bd-code">/api/v1/x/{slug}</code>
      </div>
      <RecordTable key={slug} slug={slug} spec={spec.data} columns={defaultColumns(spec.data, 8)} />
    </div>
  );
}
