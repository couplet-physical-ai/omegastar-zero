import { useEffect, useState } from "react";

import { api } from "../api/client";
import { modules as registry } from "../modules/registry";
import { REQUIRED_MODULES, type ServerModule, moduleIcon } from "../shell/nav";
import { useSession } from "../shell/session";
import {
  Button,
  Checkbox,
  Dialog,
  EmptyState,
  Field,
  GroupHeader,
  Icon,
  IconButton,
  Input,
  List,
  ListItem,
  Spinner,
  StatusDot,
  Switch,
  Textarea,
  useToast,
} from "../ui";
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
  const [source, setSource] = useState("");
  const [manifest, setManifest] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async () => {
    const body = installBody(source, manifest);
    if ("error" in body) {
      setError(body.error);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const made = await api.post<{ name: string }>("/api/v1/services", body.body);
      onDone(made.name);
    } catch (failure) {
      setError(reason(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      wide
      title="Install a service module"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void submit()} disabled={busy}>
            {busy ? "Installing…" : "Install"}
          </Button>
        </>
      }
    >
      <Field
        label="Manifest URL, image or add-on"
        hint="An https URL of omz-module.json, an image with /omz-module.json inside, or the id of an add-on"
      >
        <Input mono value={source} onChange={(event) => setSource(event.target.value)} placeholder="ghcr.io/org/app:1.0.0" />
      </Field>
      <Field label="Or paste omz-module.json" error={error || undefined}>
        <Textarea rows={8} value={manifest} onChange={(event) => setManifest(event.target.value)} spellCheck={false} />
      </Field>
    </Dialog>
  );
}

/** Asks before removing a service module, and whether its data goes too. */
function RemoveDialog({ module, onClose, onDone }: { module: ServerModule; onClose: () => void; onDone: () => void }) {
  const [purge, setPurge] = useState(false);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const remove = async () => {
    setBusy(true);
    try {
      await api.del(`/api/v1/services/${encodeURIComponent(module.id)}${purge ? "?purge=true" : ""}`);
      onDone();
    } catch (failure) {
      toast({ message: `Could not remove ${module.name}`, hint: reason(failure), tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      title={`Remove ${module.name}?`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" onClick={() => void remove()} disabled={busy}>
            {busy ? "Removing…" : "Remove"}
          </Button>
        </>
      }
    >
      <p>The module stops and its pages, operations and permissions go away.</p>
      <Checkbox label="Also delete its data (its database schema and secrets)" checked={purge} onChange={setPurge} />
    </Dialog>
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
  const toggle = async (module: ServerModule, enabled: boolean) => {
    setBusy(module.id);
    try {
      await api.patch(`/api/modules/${encodeURIComponent(module.id)}`, { enabled });
      await reloadModules();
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
        <Addons key={services.map((module) => module.id).join(",")} onInstalled={() => void reloadModules()} />
      ) : null}
      {installing ? (
        <InstallDialog
          onClose={() => setInstalling(false)}
          onDone={(name) => {
            setInstalling(false);
            toast({ message: `${name} installed`, tone: "ok" });
            void reloadModules();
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
            void reloadModules();
          }}
        />
      ) : null}
    </div>
  );
}
