import { useCallback, useState } from "react";

import { ApiError } from "../../api/client";
import { navigate } from "../../platform/PlatformRoutes";
import { listApis, purgeApi, updateApi } from "../../platform/api";
import { forgetSpecs } from "../../platform/views/sections";
import type { ApiDetail, ApiStatus } from "../../platform/types";
import { useAsync } from "../../platform/useAsync";
import { Button, EmptyState, fieldAria, FormDialog, FormField, formKey, GroupHeader, Input, Spinner, StatusDot, Table, TextField, Toolbar, type Tone, useForm, useToast } from "../../ui";
import { routePath } from "./route";
import { apiSlug, apiTitle } from "./rules";
import { slugify } from "./specEdit";

const STATUS_TONE: Record<ApiStatus, Tone> = { live: "ok", archived: "neutral" };

export function StatusWord({ status }: { status: ApiStatus }) {
  return <StatusDot tone={STATUS_TONE[status]} label={status[0]?.toUpperCase() + status.slice(1)} />;
}

const errorText = (e: unknown) => (e instanceof ApiError ? [e.message, e.hint].filter(Boolean).join(" — ") : String(e));

/** The new-API draft lives in session storage until its first save. */
export const DRAFT_KEY = "omz.builder.new-api";

interface NewApiValues {
  title: string;
  slug: string;
}

function NewApiDialog({ onClose, taken }: { onClose: () => void; taken: string[] }) {
  const form = useForm({
    formKey: formKey("builder", "new-api"),
    initial: { title: "", slug: "" },
    rules: { title: apiTitle, slug: apiSlug(taken) },
    onSubmit: (values: NewApiValues) => {
      const slug = values.slug.trim();
      sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ title: values.title.trim(), slug }));
      return slug;
    },
    onSuccess: (slug) => {
      onClose();
      navigate(routePath({ tab: "apis", api: slug }));
    },
  });
  const { title, slug } = form.values;
  // The slug follows the title until it is typed by hand.
  const retitle = (next: string) => {
    const follows = slug === "" || slug === slugify(title);
    form.patch(follows ? { title: next, slug: next.trim() ? slugify(next) : "" } : { title: next });
  };
  return (
    <FormDialog form={form} title="New API" submit="Create" onClose={onClose} className="bd-stack">
      <FormField name="title" label="Title">
        {(f) => (
          <Input
            id={f.id}
            name={f.name}
            autoFocus
            value={title}
            placeholder="Purchase requests"
            maxLength={f.maxLength}
            onChange={(e) => retitle(e.target.value)}
            onBlur={f.onBlur}
            {...fieldAria(f)}
          />
        )}
      </FormField>
      <TextField name="slug" label="Slug" mono hint={`Records live at /api/v1/x/${slug.trim() || "<slug>"}`} />
    </FormDialog>
  );
}

/** Purging drops an archived API's table and every record in it, so it asks for the slug, typed (`?mode=purge`). */
export function PurgeApiDialog({ api, onClose, onPurged }: { api: ApiDetail; onClose: () => void; onPurged: () => void }) {
  // No draft: the dialog keeps the typed slug itself and never stores it.
  const form = useForm({
    formKey: null,
    initial: {},
    onSubmit: () => purgeApi(api.slug),
    onSuccess: () => {
      forgetSpecs();
      onPurged();
    },
  });
  return (
    <FormDialog
      danger
      form={form}
      title={`Purge ${api.spec.title}?`}
      description={`Its table and every record in it are deleted, with its revisions, and /api/v1/x/${api.slug} stops answering. This cannot be undone.`}
      submit="Purge API"
      confirm={{ text: api.slug }}
      onClose={onClose}
    />
  );
}

/** Saving the stored spec again makes an archived API live (`platform.apis.update`), its records as they were. */
export const restoreApi = (api: ApiDetail) => updateApi(api.slug, api.spec, api.revision, [], "Restored");

function ArchivedApis({ rows, onChanged }: { rows: ApiDetail[]; onChanged: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [purging, setPurging] = useState<ApiDetail | null>(null);
  if (rows.length === 0) return null;
  const restore = async (api: ApiDetail) => {
    setBusy(api.slug);
    try {
      await restoreApi(api);
      forgetSpecs();
      toast({ message: `Restored ${api.spec.title}`, hint: "Its records and endpoints are back.", tone: "ok" });
      onChanged();
    } catch (e) {
      toast({ message: "Could not restore", hint: errorText(e), tone: "error" });
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="bd-archived" aria-labelledby="bd-archived-title">
      <GroupHeader label={<span id="bd-archived-title">Archived</span>} count={rows.length} />
      <Table<ApiDetail>
        label="Archived APIs"
        rows={rows}
        rowKey={(r) => r.slug}
        columns={[
          { key: "title", header: "Title", render: (r) => <span className="bd-strong">{r.spec.title}</span> },
          { key: "slug", header: "Endpoint", render: (r) => <code className="bd-code">/api/v1/x/{r.slug}</code> },
          {
            key: "actions",
            header: "",
            align: "right",
            render: (r) => (
              <span className="bd-row-actions">
                <Button size="sm" busy={busy === r.slug} disabled={busy !== null} aria-label={`Restore ${r.spec.title}`} onClick={() => void restore(r)}>
                  Restore
                </Button>
                <Button size="sm" variant="danger" disabled={busy !== null} aria-label={`Purge ${r.spec.title}`} onClick={() => setPurging(r)}>
                  Purge
                </Button>
              </span>
            ),
          },
        ]}
      />
      {purging ? (
        <PurgeApiDialog
          api={purging}
          onClose={() => setPurging(null)}
          onPurged={() => {
            toast({ message: `Purged ${purging.spec.title}`, tone: "ok" });
            setPurging(null);
            onChanged();
          }}
        />
      ) : null}
    </section>
  );
}

export function ApisTab() {
  const load = useCallback(() => listApis(), []);
  const apis = useAsync("apis", load);
  const [creating, setCreating] = useState(false);
  const all = apis.data ?? [];
  const rows = all.filter((r) => r.status !== "archived");
  const archived = all.filter((r) => r.status === "archived");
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
        <>
          <Table<ApiDetail>
            label="APIs"
            rows={rows}
            rowKey={(r) => r.slug}
            onRowClick={(r) => navigate(routePath({ tab: "apis", api: r.slug }))}
            empty={
              <EmptyState
                icon="database"
                title={archived.length ? "No live APIs" : "No APIs yet"}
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
          <ArchivedApis rows={archived} onChanged={apis.refresh} />
        </>
      )}
      {creating ? <NewApiDialog onClose={() => setCreating(false)} taken={all.map((r) => r.slug)} /> : null}
    </div>
  );
}
