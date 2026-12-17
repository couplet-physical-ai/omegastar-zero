import { useCallback, useState } from "react";

import { ApiError } from "../../api/client";
import { describeAudience } from "../../platform/layout";
import { refreshPlatform } from "../../platform/nav";
import { addPluginFromUrl, deletePlugin, deletePluginVersion, listPlugins, patchPlugin, putPlugin, uploadPluginBundle } from "../../platform/api";
import { emptyAudience, type Audience, type PluginSummary } from "../../platform/types";
import { useAsync } from "../../platform/useAsync";
import {
  Button,
  Drawer,
  EmptyState,
  FileField,
  Form,
  FormDialog,
  type FormRules,
  formKey,
  SelectField,
  Spinner,
  StatusDot,
  SubmitButton,
  Switch,
  Table,
  TextField,
  Toolbar,
  useForm,
  useToast,
} from "../../ui";
import { pathFields } from "../../platform/formErrors";
import { AudienceField } from "./AudiencePicker";
import { pluginId } from "./rules";

const errorText = (e: unknown) => (e instanceof ApiError ? [e.message, e.hint].filter(Boolean).join(" — ") : String(e));

export { PLUGIN_ID } from "./rules";

type Source = "url" | "file";

interface RegisterValues {
  id: string;
  name: string;
  source: Source;
  url: string;
  bundle: File | null;
}

const START: RegisterValues = { id: "", name: "", source: "url", url: "", bundle: null };

/** Which of the URL and the file is needed follows the chosen source. */
const REGISTER_RULES: FormRules<RegisterValues> = {
  id: pluginId,
  name: { label: "Name", required: true },
  url: { label: "Remote entry URL", required: (values) => values.source === "url", format: "url" },
  bundle: { label: "Bundle file", required: (values) => values.source === "file" },
};

const pluginField = (path: string): string | null => (path === "id" || path === "name" || path === "url" ? path : path.startsWith("bundle") ? "bundle" : null);

function RegisterDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const form = useForm({
    formKey: formKey("builder", "register-plugin"),
    initial: START,
    rules: REGISTER_RULES,
    onSubmit: async (values: RegisterValues) => {
      const id = values.id.trim();
      try {
        await putPlugin(id, { name: values.name.trim() });
        return values.source === "url" || !values.bundle ? await addPluginFromUrl(id, values.url.trim()) : await uploadPluginBundle(id, values.bundle);
      } catch (error) {
        throw pathFields(error, pluginField);
      }
    },
    onSuccess: (out, values) => {
      toast({ message: `Registered ${values.name.trim()}`, hint: `Version ${out.version}`, tone: "ok" });
      onDone();
      onClose();
    },
  });
  return (
    <FormDialog form={form} title="Register a plugin" submit="Register" onClose={onClose} className="bd-stack">
      <TextField name="id" label="Plugin id" mono autoFocus placeholder="acme.board" />
      <TextField name="name" label="Name" placeholder="Board" />
      <SelectField
        name="source"
        label="Source"
        options={[
          { value: "url", label: "Remote entry URL" },
          { value: "file", label: "Upload a bundle file" },
        ]}
      />
      {form.values.source === "url" ? (
        <TextField name="url" label="Remote entry URL" type="url" mono hint="The plugin's built remoteEntry.js or its bundle archive." placeholder="https://plugins.example.com/board/remoteEntry.js" />
      ) : (
        <FileField name="bundle" label="Bundle file" hint="The .tgz or .zip the plugin's build wrote." accept=".tgz,.tar.gz,.zip" />
      )}
    </FormDialog>
  );
}

function DeleteVersionDialog({ plugin, version, onClose, onDone }: { plugin: PluginSummary; version: string; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const form = useForm({
    formKey: null,
    initial: {},
    onSubmit: () => deletePluginVersion(plugin.id, version),
    onSuccess: () => {
      toast({ message: `Deleted version ${version}`, tone: "ok" });
      onDone();
      onClose();
    },
  });
  return (
    <FormDialog
      danger
      form={form}
      title={`Delete version ${version} of ${plugin.name}?`}
      description="Its stored files go too. The current version and the others stay."
      submit="Delete version"
      onClose={onClose}
    />
  );
}

function PluginDrawer({ plugin, onClose, onChanged }: { plugin: PluginSummary; onClose: () => void; onChanged: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  const form = useForm({
    formKey: formKey("builder", "plugin", plugin.id, "audience"),
    initial: { audience: plugin.audience ?? emptyAudience() },
    onSubmit: (values: { audience: Audience }) => patchPlugin(plugin.id, { audience: values.audience }),
    onSuccess: () => {
      toast({ message: "Audience saved", tone: "ok" });
      onChanged();
      void refreshPlatform();
    },
  });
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
            disabled={busy || form.submitting}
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
          <SubmitButton form={form} disabled={busy}>
            Save audience
          </SubmitButton>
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
        <Form form={form} aria-label="Who gets it">
          <AudienceField name="audience" label="Who gets it" />
        </Form>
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
                    <>
                      <Button size="sm" disabled={busy} onClick={() => void run(`Now on ${v.version}`, () => patchPlugin(plugin.id, { current_version: v.version }))}>
                        Make current
                      </Button>
                      <Button size="sm" variant="ghost" icon="trash" disabled={busy} aria-label={`Delete version ${v.version}`} onClick={() => setDeleting(v.version)}>
                        Delete
                      </Button>
                    </>
                  )}
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </div>
      {deleting ? <DeleteVersionDialog plugin={plugin} version={deleting} onClose={() => setDeleting(null)} onDone={onChanged} /> : null}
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
      {registering ? <RegisterDialog onClose={() => setRegistering(false)} onDone={plugins.refresh} /> : null}
      {opened ? <PluginDrawer key={opened.id} plugin={opened} onClose={() => setOpen(null)} onChanged={plugins.refresh} /> : null}
    </div>
  );
}
