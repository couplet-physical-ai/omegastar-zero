import { useCallback, useState } from "react";

import { ApiError } from "../../api/client";
import { navigate } from "../../platform/PlatformRoutes";
import { listApis } from "../../platform/api";
import type { ApiDetail, ApiStatus } from "../../platform/types";
import { useAsync } from "../../platform/useAsync";
import { Button, Dialog, EmptyState, Field, Input, Spinner, StatusDot, Table, Toolbar, type Tone } from "../../ui";
import { routePath } from "./route";
import { SLUG, slugify } from "./specEdit";

const STATUS_TONE: Record<ApiStatus, Tone> = { live: "ok", archived: "neutral" };

export function StatusWord({ status }: { status: ApiStatus }) {
  return <StatusDot tone={STATUS_TONE[status]} label={status[0]?.toUpperCase() + status.slice(1)} />;
}

const errorText = (e: unknown) => (e instanceof ApiError ? [e.message, e.hint].filter(Boolean).join(" — ") : String(e));

/** The new-API draft lives in session storage until its first save. */
export const DRAFT_KEY = "omz.builder.new-api";

function NewApiDialog({ open, onClose, taken }: { open: boolean; onClose: () => void; taken: string[] }) {
  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  const shown = slug || slugify(title);
  const problem = !title.trim() ? null : !SLUG.test(shown) ? "Use 1-30 lowercase letters, digits or dashes, starting with a letter." : taken.includes(shown) ? "That slug is taken." : null;
  const create = () => {
    sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ title: title.trim(), slug: shown }));
    onClose();
    navigate(routePath({ tab: "apis", api: shown }));
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="New API"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!title.trim() || problem !== null} onClick={create}>
            Create
          </Button>
        </>
      }
    >
      <div className="bd-stack">
        <Field label="Title">{(id) => <Input id={id} autoFocus value={title} placeholder="Purchase requests" onChange={(e) => setTitle(e.target.value)} />}</Field>
        <Field label="Slug" hint={`Records live at /api/v1/x/${shown || "<slug>"}`} error={problem}>
          {(id) => <Input id={id} mono value={shown} onChange={(e) => setSlug(e.target.value)} />}
        </Field>
      </div>
    </Dialog>
  );
}

export function ApisTab() {
  const load = useCallback(() => listApis(), []);
  const apis = useAsync("apis", load);
  const [creating, setCreating] = useState(false);
  const rows = apis.data ?? [];
  return (
    <div className="bd-panel">
      <Toolbar>
        <span className="bd-count">{apis.data ? `${rows.length} ${rows.length === 1 ? "API" : "APIs"}` : ""}</span>
        <Toolbar.Spacer />
        <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>
          New API
        </Button>
      </Toolbar>
      {apis.error ? (
        <EmptyState title="Could not load APIs" body={errorText(apis.error)} action={<Button onClick={apis.refresh}>Try again</Button>} />
      ) : !apis.data ? (
        <Spinner />
      ) : (
        <Table<ApiDetail>
          label="APIs"
          rows={rows}
          rowKey={(r) => r.slug}
          onRowClick={(r) => navigate(routePath({ tab: "apis", api: r.slug }))}
          empty={
            <EmptyState
              icon="database"
              title="No APIs yet"
              body="An API is a record type with typed fields. You get its table, REST endpoints, agent tools and forms without writing code."
              action={
                <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>
                  New API
                </Button>
              }
            />
          }
          columns={[
            { key: "title", header: "Title", render: (r) => <span className="bd-strong">{r.spec.title}</span> },
            { key: "slug", header: "Endpoint", render: (r) => <code className="bd-code">/api/v1/x/{r.slug}</code> },
            { key: "fields", header: "Fields", render: (r) => <span className="pf-muted">{Object.keys(r.spec.fields).join(", ")}</span> },
            { key: "status", header: "Status", width: 110, render: (r) => <StatusWord status={r.status} /> },
            { key: "revision", header: "Rev", width: 60, align: "right", render: (r) => r.revision },
          ]}
        />
      )}
      <NewApiDialog key={String(creating)} open={creating} onClose={() => setCreating(false)} taken={rows.map((r) => r.slug)} />
    </div>
  );
}
