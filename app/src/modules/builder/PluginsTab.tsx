import { useCallback, useState } from "react";

import { ApiError } from "../../api/client";
import { describeAudience } from "../../platform/layout";
import { refreshPlatform } from "../../platform/nav";
import { addPluginFromUrl, deletePlugin, listPlugins, patchPlugin, putPlugin, uploadPluginBundle } from "../../platform/api";
import { emptyAudience, type Audience, type PluginSummary } from "../../platform/types";
import { useAsync } from "../../platform/useAsync";
import { Button, Dialog, Drawer, EmptyState, Field, Input, Select, Spinner, StatusDot, Switch, Table, Toolbar, useToast } from "../../ui";
import { AudiencePicker } from "./AudiencePicker";

const errorText = (e: unknown) => (e instanceof ApiError ? [e.message, e.hint].filter(Boolean).join(" — ") : String(e));

/** Plugin ids: two to four dot-separated parts, e.g. `acme.board`. */
export const PLUGIN_ID = /^[a-z0-9]+(\.[a-z0-9][a-z0-9-]{0,40}){1,3}$/;

type Source = "url" | "file";

function RegisterDialog({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [source, setSource] = useState<Source>("url");
  const [url, setUrl] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const idProblem = id && !PLUGIN_ID.test(id) ? "Use dot-separated lowercase parts, e.g. acme.board" : null;
  const ready = PLUGIN_ID.test(id) && name.trim() !== "" && (source === "url" ? /^https?:\/\//.test(url.trim()) : file !== null);
  const register = async () => {
    setBusy(true);
    try {
      await putPlugin(id, { name: name.trim() });
      const out = source === "url" ? await addPluginFromUrl(id, url.trim()) : await uploadPluginBundle(id, file as File);
      toast({ message: `Registered ${name.trim()}`, hint: `Version ${out.version}`, tone: "ok" });
      onDone();
      onClose();
    } catch (e) {
      toast({ message: "Could not register the plugin", hint: errorText(e), tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Register a plugin"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} disabled={!ready} onClick={register}>
            Register
          </Button>
        </>
      }
    >
      <div className="bd-stack">
        <Field label="Plugin id" error={idProblem}>
          {(fid) => <Input id={fid} mono autoFocus value={id} placeholder="acme.board" onChange={(e) => setId(e.target.value.trim())} />}
        </Field>
        <Field label="Name">{(fid) => <Input id={fid} value={name} placeholder="Board" onChange={(e) => setName(e.target.value)} />}</Field>
        <Field label="Source">
          {(fid) => (
            <Select
              id={fid}
              value={source}
              onChange={(v) => setSource(v as Source)}
              options={[
                { value: "url", label: "Remote entry URL" },
                { value: "file", label: "Upload a bundle file" },
              ]}
            />
          )}
        </Field>
        {source === "url" ? (
          <Field label="Remote entry URL" hint="The plugin's built remoteEntry.js or its bundle archive.">
            {(fid) => <Input id={fid} mono value={url} placeholder="https://plugins.example.com/board/remoteEntry.js" onChange={(e) => setUrl(e.target.value)} />}
          </Field>
        ) : (
          <Field label="Bundle file" hint="The .tgz or .zip the plugin's build wrote.">
            {(fid) => <input id={fid} type="file" accept=".tgz,.tar.gz,.zip" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />}
          </Field>
        )}
      </div>
    </Dialog>
  );
}

function PluginDrawer({ plugin, onClose, onChanged }: { plugin: PluginSummary; onClose: () => void; onChanged: () => void }) {
  const toast = useToast();
  const [audience, setAudience] = useState<Audience>(plugin.audience ?? emptyAudience());
  const [busy, setBusy] = useState(false);
  const run = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      toast({ message: label, tone: "ok" });
      onChanged();
      void refreshPlatform();
    } catch (e) {
      toast({ message: "That did not work", hint: errorText(e), tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Drawer
      open
      onClose={onClose}
      title={plugin.name}
      footer={
        <>
          <Button
            variant="danger"
            icon="trash"
            disabled={busy}
            onClick={() =>
              void run(`Removed ${plugin.name}`, async () => {
                await deletePlugin(plugin.id);
                onClose();
              })
            }
          >
            Remove
          </Button>
          <span className="bd-spacer" />
          <Button variant="primary" busy={busy} onClick={() => void run("Audience saved", () => patchPlugin(plugin.id, { audience }))}>
            Save audience
          </Button>
        </>
      }
    >
      <div className="bd-stack">
        <dl className="pf-detail">
          <div className="pf-detail__row">
            <dt>Id</dt>
            <dd className="pf-mono">{plugin.id}</dd>
          </div>
          <div className="pf-detail__row">
            <dt>Version</dt>
            <dd>{plugin.current_version ?? "—"}</dd>
          </div>
          <div className="pf-detail__row">
            <dt>Enabled</dt>
            <dd>
              <Switch label="Enabled" checked={plugin.enabled} disabled={busy} onChange={(enabled) => void run(enabled ? "Enabled" : "Disabled", () => patchPlugin(plugin.id, { enabled }))} />
            </dd>
          </div>
        </dl>
        <span className="bd-label">Who gets it</span>
        <AudiencePicker value={audience} onChange={setAudience} />
        {(plugin.versions ?? []).length > 0 ? (
          <>
            <span className="bd-label">Versions</span>
            <ul className="bd-versions">
              {(plugin.versions ?? []).map((v) => (
                <li key={v.version}>
                  <span className="bd-strong">{v.version}</span>
                  <span className="pf-muted pf-small">{v.source.kind === "url" ? v.source.url : "uploaded"}</span>
                  {v.version === plugin.current_version ? (
                    <StatusDot tone="ok" label="Current" />
                  ) : (
                    <Button size="sm" disabled={busy} onClick={() => void run(`Now on ${v.version}`, () => patchPlugin(plugin.id, { current_version: v.version }))}>
                      Make current
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </div>
    </Drawer>
  );
}

export function PluginsTab() {
  const toast = useToast();
  const load = useCallback(() => listPlugins(), []);
  const plugins = useAsync("plugins", load);
  const [registering, setRegistering] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const rows = plugins.data ?? [];
  const opened = rows.find((p) => p.id === open);
  const toggle = async (p: PluginSummary, enabled: boolean) => {
    try {
      await patchPlugin(p.id, { enabled });
      plugins.refresh();
      void refreshPlatform();
    } catch (e) {
      toast({ message: "Could not change the plugin", hint: errorText(e), tone: "error" });
    }
  };
  return (
    <div className="bd-panel">
      <Toolbar>
        <span className="bd-count">{plugins.data ? `${rows.length} ${rows.length === 1 ? "plugin" : "plugins"}` : ""}</span>
        <Toolbar.Spacer />
        <Button variant="primary" icon="plus" onClick={() => setRegistering(true)}>
          Register plugin
        </Button>
      </Toolbar>
      {plugins.error ? (
        <EmptyState title="Could not load plugins" body={errorText(plugins.error)} action={<Button onClick={plugins.refresh}>Try again</Button>} />
      ) : !plugins.data ? (
        <Spinner />
      ) : (
        <Table<PluginSummary>
          label="Plugins"
          rows={rows}
          rowKey={(p) => p.id}
          onRowClick={(p) => setOpen(p.id)}
          empty={<EmptyState icon="box" title="No plugins" body="Plugins add spaces and pages built with the SDK. Register one by its remote entry URL or a bundle file." />}
          columns={[
            { key: "name", header: "Name", render: (p) => <span className="bd-strong">{p.name}</span> },
            { key: "id", header: "Id", render: (p) => <code className="bd-code">{p.id}</code> },
            { key: "version", header: "Version", width: 90, render: (p) => p.current_version ?? "—" },
            { key: "audience", header: "Audience", render: (p) => <span className="pf-muted">{describeAudience(p.audience ?? emptyAudience())}</span> },
            {
              key: "enabled",
              header: "Enabled",
              width: 90,
              render: (p) => (
                <span onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()} role="presentation">
                  <Switch label={`${p.name} enabled`} checked={p.enabled} onChange={(on) => void toggle(p, on)} />
                </span>
              ),
            },
          ]}
        />
      )}
      <RegisterDialog key={String(registering)} open={registering} onClose={() => setRegistering(false)} onDone={plugins.refresh} />
      {opened ? <PluginDrawer key={opened.id} plugin={opened} onClose={() => setOpen(null)} onChanged={plugins.refresh} /> : null}
    </div>
  );
}
