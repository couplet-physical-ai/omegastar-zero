import { useCallback, useState } from "react";

import { ApiError } from "../../api/client";
import { describeAudience } from "../../platform/layout";
import { refreshPlatform } from "../../platform/nav";
import { navigate } from "../../platform/PlatformRoutes";
import { addPluginFromUrl, deletePlugin, deletePluginVersion, listPlugins, patchPlugin, putPlugin, uploadPluginBundle } from "../../platform/api";
import { emptyAudience, type Audience, type PluginIngest, type PluginSummary } from "../../platform/types";
import { useAsync } from "../../platform/useAsync";
import {
  Button,
  CheckboxField,
  Drawer,
  EmptyState,
  FileField,
  Form,
  FormDialog,
  type FormRules,
  formKey,
  SelectField,
  sentence,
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

const LIST = new Intl.ListFormat("en", { type: "conjunction" });

/** What the server noticed about the last version stored for a plugin (`warnings` of `platform.plugins.version_add`). */
export interface UploadNotes {
  version: string;
  warnings: string[];
}

/**
 * A service module's UI, registered by the server as `service.<module id>`.
 * The module manages it: an install or update registers it again, and its switch turns it on and off.
 * So the Builder shows it read-only.
 */
export const isServicePlugin = (plugin: Pick<PluginSummary, "id">): boolean => plugin.id.startsWith("service.");

const MANAGED = "Managed in Settings › Modules";
const MODULES_PATH = "/settings/modules";

/** `single` for a list of one, else `many`. */
const one = (list: readonly string[], single: string, many: string) => (list.length === 1 ? single : many);

const WARNINGS_ADVICE = "Fix the bundle and upload it again as a new version.";

/** The toast after a version was stored: a warning, with what the server noticed, when it noticed anything. */
function storedToast(message: string, out: PluginIngest, ok: string) {
  const warnings = out.warnings ?? [];
  if (warnings.length === 0) return { message, hint: ok, tone: "ok" as const };
  return { message: `${message}, with warnings`, hint: [...warnings.map(sentence), WARNINGS_ADVICE].join(" "), tone: "warn" as const };
}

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
/**
 * Which of the URL and the file is needed follows the chosen source. A taken id is refused on the page: registering
 * it again would rename the plugin and clear its description, and a new version is uploaded from its drawer.
 */
const registerRules = (taken: readonly string[]): FormRules<RegisterValues> => ({
  id: {
    ...pluginId,
    check: (value) => {
      const id = String(value).trim();
      if (isServicePlugin({ id })) return "Ids that start with service. belong to service modules. Start it with your own name, such as acme.board.";
      return taken.includes(id) ? "A plugin with this id is registered. Open it in the list to upload a new version." : null;
    },
  },
  name: { label: "Name", required: true },
  url: { label: "Remote entry URL", required: (values) => values.source === "url", format: "url" },
  bundle: { label: "Bundle file", required: (values) => values.source === "file" },
});

const pluginField = (path: string): string | null => (path === "id" || path === "name" || path === "url" ? path : path.startsWith("bundle") || path === "version" ? "bundle" : null);

function RegisterDialog({ taken, onClose, onDone }: { taken: readonly string[]; onClose: () => void; onDone: (id: string, out: PluginIngest) => void }) {
  const toast = useToast();
  const form = useForm({
    formKey: formKey("builder", "register-plugin"),
    initial: START,
    rules: registerRules(taken),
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
      toast(storedToast(`Registered ${values.name.trim()}`, out, `Version ${out.version}`));
      onDone(values.id.trim(), out);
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
        <TextField name="url" label="Remote entry URL" type="url" mono hint="The plugin's built remoteEntry.js. For a .tgz or .zip, choose Upload a bundle file." placeholder="https://plugins.example.com/board/remoteEntry.js" />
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

/** Removing a plugin deletes it with every version, so it asks first and names what goes. */
function RemovePluginDialog({ plugin, onClose, onDone }: { plugin: PluginSummary; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const form = useForm({
    formKey: null,
    initial: {},
    onSubmit: () => deletePlugin(plugin.id),
    onSuccess: () => {
      toast({ message: `Removed ${plugin.name}`, tone: "ok" });
      onDone();
    },
  });
  const pages = (plugin.contributes?.pages ?? []).map((page) => page.title);
  const versions = (plugin.versions ?? []).map((v) => v.version);
  const goes = [
    pages.length > 0 ? `${one(pages, "Its page", "Its pages")} ${LIST.format(pages)} ${one(pages, "leaves", "leave")} the sidebar for everyone.` : "It leaves the sidebar for everyone.",
    versions.length > 0 ? `${one(versions, "Version", "Versions")} ${LIST.format(versions)} ${one(versions, "is", "are")} deleted with ${one(versions, "its", "their")} stored files.` : "",
    "This cannot be undone.",
  ];
  return (
    <FormDialog danger form={form} title={`Remove ${plugin.name}?`} description={goes.filter(Boolean).join(" ")} submit="Remove plugin" onClose={onClose}>
      <p className="pf-muted pf-small">To hide it for a while, turn it off instead.</p>
    </FormDialog>
  );
}

interface UploadValues {
  bundle: File | null;
  current: boolean;
}

/** What an upload ends with: the stored version, and whether the version before it stays current. */
interface Uploaded {
  out: PluginIngest;
  kept: string | null;
  /** Why the version before could not be made current again. */
  failure: unknown;
}

/**
 * Uploads a new version of a plugin. The server makes every upload current (`platform.plugins.version_add`).
 * So with "Make it the current version" off, the version before is made current again right after (`current_version`).
 */
function UploadVersionDialog({ plugin, onClose, onDone }: { plugin: PluginSummary; onClose: () => void; onDone: (out: PluginIngest) => void }) {
  const toast = useToast();
  const before = plugin.current_version;
  const form = useForm({
    formKey: null,
    initial: { bundle: null, current: true } as UploadValues,
    rules: { bundle: { label: "Bundle file", required: true } },
    onSubmit: async (values: UploadValues): Promise<Uploaded> => {
      if (!values.bundle) throw new Error("Choose the bundle file.");
      let out: PluginIngest;
      try {
        out = await uploadPluginBundle(plugin.id, values.bundle);
      } catch (error) {
        throw pathFields(error, pluginField);
      }
      if (values.current || !before || before === out.version) return { out, kept: null, failure: null };
      try {
        await patchPlugin(plugin.id, { current_version: before });
        return { out, kept: before, failure: null };
      } catch (failure) {
        return { out, kept: null, failure };
      }
    },
    onSuccess: ({ out, kept, failure }) => {
      toast(storedToast(`Uploaded version ${out.version}`, out, kept ? `Version ${kept} stays current.` : "It is now the current version."));
      if (failure) {
        toast({ message: `Version ${out.version} is now current`, hint: `${sentence(errorText(failure))} Use Make current on version ${before} to go back.`, tone: "error" });
      }
      onDone(out);
      onClose();
    },
  });
  return (
    <FormDialog form={form} title={`Upload a new version of ${plugin.name}`} submit={form.submitting ? "Uploading…" : "Upload"} onClose={onClose} className="bd-stack">
      <FileField name="bundle" label="Bundle file" hint="The .tgz or .zip the plugin's build wrote. Its omegastar-plugin.json names the version." accept=".tgz,.tar.gz,.zip" />
      {before ? <CheckboxField name="current" label="Make it the current version" hint={`Off keeps version ${before} current. You can switch versions later in the list.`} /> : null}
    </FormDialog>
  );
}

function PluginDrawer({ plugin, notes, onClose, onChanged, onStored }: { plugin: PluginSummary; notes: UploadNotes | null; onClose: () => void; onChanged: () => void; onStored: (out: PluginIngest) => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const versions = plugin.versions ?? [];
  const managed = isServicePlugin(plugin);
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
        managed ? (
          <>
            <span className="bd-spacer" />
            <Button
              onClick={() => {
                onClose();
                navigate(MODULES_PATH);
              }}
            >
              Open Settings › Modules
            </Button>
          </>
        ) : (
          <>
            <Button variant="danger" icon="trash" disabled={busy || form.submitting} onClick={() => setRemoving(true)}>
              Remove
            </Button>
            <span className="bd-spacer" />
            <SubmitButton form={form} disabled={busy}>
              Save audience
            </SubmitButton>
          </>
        )
      }
    >
      <div className="bd-stack">
        {managed ? <p className="pf-muted pf-small">This is a service module's UI. Turn it on or off, update it or remove it in Settings › Modules.</p> : null}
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
              {managed ? (
                <StatusDot tone={plugin.enabled ? "ok" : "neutral"} label={plugin.enabled ? "On" : "Off"} />
              ) : (
                <Switch label="Enabled" checked={plugin.enabled} disabled={busy} onChange={(enabled) => void run(enabled ? "Enabled" : "Disabled", () => patchPlugin(plugin.id, { enabled }))} />
              )}
            </dd>
          </div>
          {managed ? (
            <div className="pf-detail__row">
              <dt>Who gets it</dt>
              <dd>{describeAudience(plugin.audience ?? emptyAudience())}</dd>
            </div>
          ) : null}
        </dl>
        {managed ? null : (
          <Form form={form} aria-label="Who gets it">
            <AudienceField name="audience" label="Who gets it" />
          </Form>
        )}
        <Toolbar>
          <span className="bd-label">Versions</span>
          <Toolbar.Spacer />
          {managed ? null : (
            <Button size="sm" icon="upload" disabled={busy} onClick={() => setUploading(true)}>
              Upload new version
            </Button>
          )}
        </Toolbar>
        {notes && notes.warnings.length > 0 && versions.some((v) => v.version === notes.version) ? (
          <div className="bd-stack" role="group" aria-label={`Warnings about version ${notes.version}`}>
            <span className="bd-label">The server noticed this about version {notes.version}</span>
            <ul className="bd-issues">
              {notes.warnings.map((warning) => (
                <li key={warning}>
                  <StatusDot tone="warn" />
                  {sentence(warning)}
                </li>
              ))}
            </ul>
            <span className="pf-muted pf-small">{WARNINGS_ADVICE}</span>
          </div>
        ) : null}
        {versions.length > 0 ? (
          <ul className="bd-versions">
            {versions.map((v) => (
              <li key={v.version}>
                <span className="bd-strong">{v.version}</span>
                <span className="pf-muted pf-small">{v.source.kind === "url" ? v.source.url : "uploaded"}</span>
                {v.version === plugin.current_version ? (
                  <StatusDot tone="ok" label="Current" />
                ) : managed ? null : (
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
        ) : (
          <p className="pf-muted pf-small">No versions yet. Upload the bundle the plugin's build wrote.</p>
        )}
      </div>
      {deleting ? <DeleteVersionDialog plugin={plugin} version={deleting} onClose={() => setDeleting(null)} onDone={onChanged} /> : null}
      {uploading ? (
        <UploadVersionDialog
          plugin={plugin}
          onClose={() => setUploading(false)}
          onDone={(out) => {
            onStored(out);
            onChanged();
            void refreshPlatform();
          }}
        />
      ) : null}
      {removing ? (
        <RemovePluginDialog
          plugin={plugin}
          onClose={() => setRemoving(false)}
          onDone={() => {
            setRemoving(false);
            onChanged();
            void refreshPlatform();
            onClose();
          }}
        />
      ) : null}
    </Drawer>
  );
}

export function PluginsTab() {
  const toast = useToast();
  const load = useCallback(() => listPlugins(), []);
  const plugins = useAsync("plugins", load);
  const [registering, setRegistering] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  // Per plugin, what the server noticed about the version stored last from this tab, shown in its drawer.
  const [notes, setNotes] = useState<Record<string, UploadNotes>>({});
  const noted = (id: string, out: PluginIngest) => setNotes((all) => ({ ...all, [id]: { version: out.version, warnings: out.warnings ?? [] } }));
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
            {
              key: "name",
              header: "Name",
              render: (p) => (
                <>
                  <span className="bd-strong">{p.name}</span>
                  {isServicePlugin(p) ? <div className="pf-muted pf-small">{MANAGED}</div> : null}
                </>
              ),
            },
            { key: "id", header: "Id", render: (p) => <code className="bd-code">{p.id}</code> },
            { key: "version", header: "Version", width: 90, render: (p) => p.current_version ?? "—" },
            { key: "audience", header: "Audience", render: (p) => <span className="pf-muted">{describeAudience(p.audience ?? emptyAudience())}</span> },
            {
              key: "enabled",
              header: "Enabled",
              width: 90,
              render: (p) =>
                isServicePlugin(p) ? (
                  <StatusDot tone={p.enabled ? "ok" : "neutral"} label={p.enabled ? "On" : "Off"} />
                ) : (
                  <span onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()} role="presentation">
                    <Switch label={`${p.name} enabled`} checked={p.enabled} onChange={(on) => void toggle(p, on)} />
                  </span>
                ),
            },
          ]}
        />
      )}
      {registering ? (
        <RegisterDialog
          taken={rows.map((p) => p.id)}
          onClose={() => setRegistering(false)}
          onDone={(id, out) => {
            noted(id, out);
            plugins.refresh();
          }}
        />
      ) : null}
      {opened ? (
        <PluginDrawer key={opened.id} plugin={opened} notes={notes[opened.id] ?? null} onClose={() => setOpen(null)} onChanged={plugins.refresh} onStored={(out) => noted(opened.id, out)} />
      ) : null}
    </div>
  );
}
