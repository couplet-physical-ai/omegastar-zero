import { useEffect, useState } from "react";

import { api, ApiError } from "../api/client";
import { modules as registry } from "../modules/registry";
import { refreshPlatform } from "../platform/nav";
import { REQUIRED_MODULES, type ServerModule, moduleIcon } from "../shell/nav";
import { useSession } from "../shell/session";
import {
  Button,
  CheckboxField,
  EmptyState,
  FormDialog,
  formKey,
  GroupHeader,
  Icon,
  IconButton,
  List,
  ListItem,
  Spinner,
  StatusDot,
  Switch,
  TextAreaField,
  TextField,
  useForm,
  useToast,
} from "../ui";
import { Backups } from "./Backups";
import { installManifestCodes, installRules, type InstallValues } from "./rules";
import { type CatalogEntry, installBody, offered } from "./services";

const describe = (module: ServerModule): string => {
  if (module.id === "platform") return "Custom data, APIs and layout";
  if (module.id === "mcp") return "Agent access over MCP at /mcp";
  if (module.id === "services") return "Runs service modules next to the server";
  if (module.id === "notify") return "Inbox and push notifications";
  if (module.id === "ui") return "The sidebar's default and each person's own";
  if (module.kind === "service") return "Service module";
  return registry.some((entry) => entry.id === module.id) ? "Built in" : "Plugin";
};

const reason = (failure: unknown): string => (failure instanceof Error ? failure.message : "");

/** Installs a service module from a manifest URL, an image reference or a pasted `omz-module.json`. */
function InstallDialog({ onClose, onDone }: { onClose: () => void; onDone: (name: string) => void }) {
  const form = useForm({
    formKey: formKey("settings", "install-module"),
    initial: { source: "", manifest: "" },
    rules: installRules,
    onSubmit: async (values: InstallValues) => {
      const body = installBody(values.source, values.manifest);
      // The rules let through only a source alone or a manifest that reads; this narrows the type.
      if ("error" in body) throw new Error(body.error);
      try {
        return await api.post<{ name: string }>("/api/v1/services", body.body);
      } catch (failure) {
        // The services install checks name no field, so the refusal goes on the field the manifest came from.
        if (!(failure instanceof ApiError) || !installManifestCodes.includes(failure.code) || Object.keys(failure.fields).length > 0) throw failure;
        const from = "manifest" in body.body ? "manifest" : "source";
        throw new ApiError(failure.status, failure.code, failure.message, failure.hint, { [from]: failure.message });
      }
    },
    onSuccess: (made) => onDone(made.name),
  });
  return (
    <FormDialog form={form} wide title="Install a service module" submit={form.submitting ? "Installing…" : "Install"} onClose={onClose}>
      <TextField
        name="source"
        label="Manifest URL, image or add-on"
        hint="An https URL of omz-module.json, an image with /omz-module.json inside, or the id of an add-on"
        mono
        placeholder="ghcr.io/org/app:1.0.0"
      />
      <TextAreaField name="manifest" label="Or paste omz-module.json" rows={8} mono />
    </FormDialog>
  );
}

/** Asks before removing a service module, and whether its data goes too. */
function RemoveDialog({ module, onClose, onDone }: { module: ServerModule; onClose: () => void; onDone: () => void }) {
  // No draft: a reopened dialog must never come back with "delete its data" already ticked.
  const form = useForm({
    formKey: null,
    initial: { purge: false },
    onSubmit: (values: { purge: boolean }) => api.del(`/api/v1/services/${encodeURIComponent(module.id)}${values.purge ? "?purge=true" : ""}`),
    onSuccess: onDone,
  });
  return (
    <FormDialog form={form} danger title={`Remove ${module.name}?`} submit={form.submitting ? "Removing…" : "Remove"} onClose={onClose}>
      <p>The module stops and its pages, operations and permissions go away.</p>
      <CheckboxField name="purge" label="Also delete its data (its database schema and secrets)" />
    </FormDialog>
  );
}

/** The add-ons this server offers and has not installed, each with an Install button. Read once per mount. */
function Addons({ onInstalled }: { onInstalled: () => void }) {
  const [entries, setEntries] = useState<CatalogEntry[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const toast = useToast();
  useEffect(() => {
    let live = true;
    api
      .get<{ items: CatalogEntry[] }>("/api/v1/services/catalog")
      .then((catalog) => {
        if (live) setEntries(offered(catalog.items));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);
  if (entries.length === 0) return null;
  const install = async (entry: CatalogEntry) => {
    setBusy(entry.id);
    try {
      await api.post("/api/v1/services", { source: entry.id });
      toast({ message: `${entry.name} installed`, tone: "ok" });
      onInstalled();
    } catch (failure) {
      toast({ message: `Could not install ${entry.name}`, hint: reason(failure), tone: "error" });
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="settings__group">
      <GroupHeader label="Add-ons" count={entries.length} />
      <List label="Add-ons">
        {entries.map((entry) => (
          <ListItem
            key={entry.id}
            leading={
              <span className="settings__module-icon">
                <Icon name="box" size={15} />
              </span>
            }
            title={entry.name}
            meta={`${entry.summary} · ${entry.license}`}
            trailing={
              <Button size="sm" disabled={busy !== null} onClick={() => void install(entry)}>
                {busy === entry.id ? "Installing…" : `Install ${entry.name}`}
              </Button>
            }
          />
        ))}
      </List>
    </section>
  );
}

export function Modules() {
  const { modules, reloadModules, isAdmin } = useSession();
  const [busy, setBusy] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);
  const [removing, setRemoving] = useState<ServerModule | null>(null);
  const toast = useToast();
  if (!modules) {
    return (
      <EmptyState
        icon="grid"
        title="Loading modules"
        body={<Spinner />}
        action={<Button onClick={() => void reloadModules().catch(() => undefined)}>Reload</Button>}
      />
    );
  }
  // A module's pages reach the sidebar through the platform layout, so it is read again with the module list.
  const changed = () => Promise.all([reloadModules(), refreshPlatform()]);
  const toggle = async (module: ServerModule, enabled: boolean) => {
    setBusy(module.id);
    try {
      await api.patch(`/api/modules/${encodeURIComponent(module.id)}`, { enabled });
      await changed();
      toast({ message: `${module.name} turned ${enabled ? "on" : "off"}`, tone: "ok" });
    } catch (failure) {
      toast({ message: `Could not change ${module.name}`, hint: reason(failure), tone: "error" });
    } finally {
      setBusy(null);
    }
  };
  const hosting = modules.some((module) => module.id === "services" && module.enabled);
  const row = (module: ServerModule) => {
    const required = REQUIRED_MODULES.has(module.id);
    return (
      <ListItem
        key={module.id}
        leading={
          <span className="settings__module-icon">
            <Icon name={module.kind === "service" ? "box" : moduleIcon(module.id)} size={15} />
          </span>
        }
        title={module.name}
        meta={required ? "Required" : describe(module)}
        trailing={
          <span className="settings__toggle">
            <StatusDot tone={module.enabled ? "ok" : "neutral"} label={module.enabled ? "On" : "Off"} />
            <Switch
              checked={module.enabled}
              label={`${module.name} enabled`}
              disabled={required || busy === module.id}
              onChange={(on) => void toggle(module, on)}
            />
            {module.kind === "service" && isAdmin ? (
              <IconButton icon="trash" label={`Remove ${module.name}`} size="sm" onClick={() => setRemoving(module)} />
            ) : null}
          </span>
        }
      />
    );
  };
  const shown = modules.filter((module) => module.id !== "setup");
  const builtIn = shown.filter((module) => module.kind !== "service");
  const services = shown.filter((module) => module.kind === "service");
  const install =
    isAdmin && hosting ? (
      <div className="settings__actions">
        <Button icon="plus" size="sm" onClick={() => setInstalling(true)}>
          Install a service module
        </Button>
      </div>
    ) : null;
  return (
    <div className="settings__modules">
      <section className="settings__group">
        <GroupHeader label="Built in" count={builtIn.length} />
        <List label="Modules">{builtIn.map(row)}</List>
      </section>
      {services.length > 0 || install ? (
        <section className="settings__group">
          <GroupHeader label="Service modules" count={services.length} action={install} />
          {services.length > 0 ? (
            <List label="Service modules">{services.map(row)}</List>
          ) : (
            <p className="settings__group-empty">
              None installed. A service module runs next to the server and adds its own pages, operations and permissions.
            </p>
          )}
        </section>
      ) : null}
      {isAdmin && hosting ? (
        // Remounted, so read again, whenever the installed service modules change.
        <Addons key={services.map((module) => module.id).join(",")} onInstalled={() => void changed()} />
      ) : null}
      {isAdmin && hosting ? <Backups /> : null}
      {installing ? (
        <InstallDialog
          onClose={() => setInstalling(false)}
          onDone={(name) => {
            setInstalling(false);
            toast({ message: `${name} installed`, tone: "ok" });
            void changed();
          }}
        />
      ) : null}
      {removing ? (
        <RemoveDialog
          module={removing}
          onClose={() => setRemoving(null)}
          onDone={() => {
            toast({ message: `${removing.name} removed`, tone: "ok" });
            setRemoving(null);
            void changed();
          }}
        />
      ) : null}
    </div>
  );
}
