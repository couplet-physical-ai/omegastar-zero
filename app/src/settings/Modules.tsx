import { useCallback, useEffect, useState } from "react";

import { api, ApiError } from "../api/client";
import { refreshPlatform } from "../platform/nav";
import { REQUIRED_MODULES, type ServerModule } from "../shell/nav";
import { Link } from "../shell/router";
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
  Menu,
  type MenuEntry,
  sentence,
  Spinner,
  StatusDot,
  Switch,
  TextAreaField,
  TextField,
  type ToastInput,
  useForm,
  useToast,
} from "../ui";
import { Backups } from "./Backups";
import {
  ENGINE_WORDS,
  ENGINES,
  type EngineState,
  engineTiming,
  groupModules,
  moduleDescription,
  moduleGlyph,
  moduleName,
  PASSING,
  readEngine,
  SERVICE_STATUS,
  type ServiceFacts,
  serviceFacts,
} from "./moduleList";
import "./modules.css";
import { installManifestCodes, installRules, type InstallValues } from "./rules";
import { type CatalogEntry, installBody, offered } from "./services";

/**
 * The engine states of modules `ids`, read in parallel once the list shows,
 * and again while one is installing or starting.
 * A state stays out until its answer comes, so nothing shows while it is unknown.
 */
function useEngines(ids: readonly string[]): Readonly<Record<string, EngineState>> {
  const [states, setStates] = useState<Readonly<Record<string, EngineState>>>({});
  const key = ids.join(",");
  useEffect(() => {
    const wanted = key ? key.split(",") : [];
    let live = true;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const keep = (current: Readonly<Record<string, EngineState>>, id: string, state: EngineState | null) => {
      const rest = Object.fromEntries(Object.entries(current).filter(([other]) => other !== id && wanted.includes(other)));
      return state ? { ...rest, [id]: state } : rest;
    };
    const read = (id: string) => {
      void readEngine(id).then((state) => {
        if (!live) return;
        setStates((current) => keep(current, id, state));
        if (state && PASSING.has(state)) timers.push(setTimeout(() => read(id), engineTiming.recheckMs));
      });
    };
    for (const id of wanted) read(id);
    return () => {
      live = false;
      for (const timer of timers) clearTimeout(timer);
    };
  }, [key]);
  return states;
}

/** `services.list`: what the server says of each installed service module. */
const readFacts = async (): Promise<Record<string, ServiceFacts>> => serviceFacts((await api.get<{ items: unknown[] }>("/api/v1/services")).items);

/**
 * What the server says of each installed service module (`omzero modules get` reads the same); read while it runs them.
 * `reload` reads it again after a change and gives what it read, or null when it could not.
 */
function useServiceFacts(hosting: boolean, key: string) {
  const [found, setFound] = useState<Readonly<Record<string, ServiceFacts>>>({});
  useEffect(() => {
    if (!hosting || !key) return undefined;
    let live = true;
    readFacts()
      .then((facts) => {
        if (live) setFound(facts);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [hosting, key]);
  const reload = useCallback(async (): Promise<Readonly<Record<string, ServiceFacts>> | null> => {
    try {
      const facts = await readFacts();
      setFound(facts);
      return facts;
    } catch {
      return null;
    }
  }, []);
  return { facts: found, reload };
}

/** A module that is on but not doing its work, so its row tells what happened and what to do. */
const inTrouble = (module: ServerModule, facts: ServiceFacts | undefined): boolean =>
  facts !== undefined && (facts.status === "failed" || (facts.status === "unhealthy" && module.enabled));

const ADVICE = "Update it to deploy it again, or remove it.";

/** What a failed or unhealthy module's row says happened. */
const troubleText = (facts: ServiceFacts): string => sentence(facts.detail) || (facts.status === "unhealthy" ? "It is on but does not answer." : "It did not start.");

/** The toast after a service module was turned on or updated: a success only when it runs. */
function outcome(id: string, name: string, facts: ServiceFacts | undefined, done: string): ToastInput {
  const logs = `To read its logs, run omzero modules logs ${id}.`;
  switch (facts?.status) {
    case "unhealthy":
      return { message: `${name} is on but not answering yet`, hint: `It may still be starting. If it stays unhealthy, update it or remove it. ${logs}`, tone: "warn" };
    case "failed":
      return { message: `${name} did not start`, hint: [sentence(facts.detail), ADVICE, logs].filter(Boolean).join(" "), tone: "error" };
    case "installing":
      return { message: `${name} is still starting`, hint: "Its status here changes once it answers.", tone: "info" };
    default:
      return { message: `${name} ${done}`, tone: "ok" };
  }
}

/** A service module's line under its name, `id · version · status`, so two modules with one name tell apart. */
function ServiceLine({ id, facts }: { id: string; facts: ServiceFacts | undefined }) {
  const status = facts ? SERVICE_STATUS[facts.status] : undefined;
  return (
    <span className="settings__svc-line">
      <span className="settings__svc-id">{id}</span>
      {facts?.version ? ` · ${facts.version}` : null}
      {status ? (
        <>
          {" · "}
          <StatusDot tone={status.tone} label={status.label} />
        </>
      ) : null}
    </span>
  );
}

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
        // A module of that id is installed, maybe one whose install failed: its menu offers Update and Remove.
        const said = failure.code === "module_exists" ? `${sentence(failure.message)} Update it from its menu under Service modules, or remove it first.` : failure.message;
        throw new ApiError(failure.status, failure.code, failure.message, failure.hint, { [from]: said });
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
      <p>The module stops and its pages and operations go away. Its data and the access people were given stay, so
        installing it again brings them back.</p>
      <CheckboxField
        name="purge"
        label="Also delete its data: database schema, secrets, files and the access people were given"
      />
    </FormDialog>
  );
}

interface UpdateValues {
  manifest: string;
}

/**
 * Updates a service module (`services.update`): its manifest read again from where it came from, or a pasted new one.
 * A module installed from a pasted manifest has nowhere to read it again, so it needs the new one.
 */
function UpdateDialog({ module, name, facts, onClose, onDone }: { module: ServerModule; name: string; facts: ServiceFacts; onClose: () => void; onDone: (updated: ServiceFacts | undefined) => void }) {
  const from = facts.source?.kind === "url" || facts.source?.kind === "image" ? (facts.source.value ?? "") : "";
  const form = useForm({
    formKey: formKey("settings", "update-module", module.id),
    initial: { manifest: "" },
    rules: {
      manifest: {
        label: "omz-module.json",
        required: !from,
        requiredMessage: "Paste the new omz-module.json.",
        check: (value) => {
          const body = installBody("", String(value));
          return "error" in body ? body.error : null;
        },
      },
    },
    onSubmit: async (values: UpdateValues) => {
      const pasted = values.manifest.trim();
      const body = pasted ? installBody("", pasted) : { body: {} };
      if ("error" in body) throw new Error(body.error);
      try {
        return await api.put<unknown>(`/api/v1/services/${encodeURIComponent(module.id)}`, body.body);
      } catch (failure) {
        // A refused manifest names no field; it goes on the box it was pasted in.
        if (!pasted || !(failure instanceof ApiError) || !installManifestCodes.includes(failure.code) || Object.keys(failure.fields).length > 0) throw failure;
        throw new ApiError(failure.status, failure.code, failure.message, failure.hint, { manifest: failure.message });
      }
    },
    onSuccess: (updated) => onDone(serviceFacts([updated])[module.id]),
  });
  return (
    <FormDialog
      form={form}
      wide
      title={`Update ${name}`}
      description={
        from
          ? `It reads omz-module.json again from ${from} and deploys it again. Its data and secrets stay.`
          : "It was installed from a pasted manifest, so paste the new one. Its data and secrets stay."
      }
      submit={form.submitting ? "Updating…" : "Update"}
      onClose={onClose}
    >
      <TextAreaField name="manifest" label={from ? "Or paste a new omz-module.json" : "New omz-module.json"} rows={8} mono />
    </FormDialog>
  );
}

type TriggerProps = { "aria-haspopup": "menu"; "aria-expanded": boolean; "aria-controls": string; onClick: () => void };

/** A service module's actions: Update (once the server said where it came from) and Remove. */
function ServiceMenu({ name, updatable, onUpdate, onRemove }: { name: string; updatable: boolean; onUpdate: () => void; onRemove: () => void }) {
  const label = `Actions for ${name}`;
  const trigger = useCallback((props: TriggerProps) => <IconButton icon="more" label={label} size="sm" {...props} />, [label]);
  const items: MenuEntry[] = [...(updatable ? [{ label: "Update…", onSelect: onUpdate }] : []), { label: "Remove…", danger: true, onSelect: onRemove }];
  return <Menu items={items} renderTrigger={trigger} />;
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
  const [updating, setUpdating] = useState<{ module: ServerModule; name: string } | null>(null);
  const toast = useToast();
  const list = modules ?? [];
  const engines = useEngines(list.filter((module) => module.enabled && module.kind !== "service" && Object.hasOwn(ENGINES, module.id)).map((module) => module.id));
  const hosting = list.some((module) => module.id === "services" && module.kind !== "service" && module.enabled);
  const groups = groupModules(list);
  const serviceKey = groups.services.map((module) => module.id).join(",");
  const { facts: serviceInfo, reload: reloadFacts } = useServiceFacts(hosting, serviceKey);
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
  const toggle = async (module: ServerModule, name: string, enabled: boolean) => {
    setBusy(module.id);
    try {
      await api.patch(`/api/modules/${encodeURIComponent(module.id)}`, { enabled });
      const [, , facts] = await Promise.all([reloadModules(), refreshPlatform(), module.kind === "service" && hosting ? reloadFacts() : null]);
      // Turning a service module on waits for its health check; one that does not answer is on, but not working yet.
      toast(outcome(module.id, name, enabled ? facts?.[module.id] : undefined, `turned ${enabled ? "on" : "off"}`));
    } catch (failure) {
      toast({ message: `Could not change ${name}`, hint: reason(failure), tone: "error" });
    } finally {
      setBusy(null);
    }
  };
  /** One module's row; `title` replaces its name, as on the hosting row. */
  const row = (module: ServerModule, title = moduleName(module)) => {
    const required = REQUIRED_MODULES.has(module.id);
    const facts = serviceInfo[module.id];
    const line = moduleDescription(module, facts?.description);
    const trouble = module.kind === "service" && inTrouble(module, facts) && facts ? facts : null;
    const meta =
      module.kind === "service" ? (
        <>
          <ServiceLine id={module.id} facts={facts} />
          <span className="settings__svc-line">{line}</span>
          {trouble ? (
            <span className="settings__svc-trouble">
              {troubleText(trouble)}{" "}
              {isAdmin ? (
                <>
                  {ADVICE} To read its logs, run <code>omzero modules logs {module.id}</code>.
                </>
              ) : (
                "An admin can update or remove it."
              )}
            </span>
          ) : null}
          {trouble && isAdmin ? (
            <span className="settings__svc-actions">
              <Button size="sm" aria-label={`Update ${title}`} onClick={() => setUpdating({ module, name: title })}>
                Update
              </Button>
            </span>
          ) : null}
        </>
      ) : required ? (
        `${line} · Required`
      ) : (
        line
      );
    const engine = module.enabled ? engines[module.id] : undefined;
    const words = engine ? ENGINE_WORDS[engine] : undefined;
    const open = ENGINES[module.id]?.open;
    return (
      <ListItem
        key={module.id}
        leading={
          <span className="settings__module-icon">
            <Icon name={moduleGlyph(module)} size={15} />
          </span>
        }
        title={title}
        meta={meta}
        trailing={
          <span className="settings__state">
            {words && open ? (
              <span className="settings__engine">
                <StatusDot tone={words.tone} label={words.label} />
                <Link to={open} className="settings__open" aria-label={`Open ${title}`}>
                  Open
                </Link>
              </span>
            ) : null}
            <span className="settings__toggle">
              <StatusDot tone={module.enabled ? "ok" : "neutral"} label={module.enabled ? "On" : "Off"} />
              <Switch
                checked={module.enabled}
                label={`${title} enabled`}
                disabled={required || busy === module.id}
                onChange={(on) => void toggle(module, title, on)}
              />
              {module.kind === "service" && isAdmin ? (
                <ServiceMenu name={title} updatable={facts !== undefined} onUpdate={() => setUpdating({ module, name: title })} onRemove={() => setRemoving(module)} />
              ) : null}
            </span>
          </span>
        }
      />
    );
  };
  const { pages, system, services } = groups;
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
        <GroupHeader label="Built in" count={pages.length} />
        <List label="Built in">{pages.map((module) => row(module))}</List>
      </section>
      {system.length > 0 ? (
        <section className="settings__group">
          <GroupHeader label="System" count={system.length} />
          <List label="System">{system.map((module) => row(module))}</List>
        </section>
      ) : null}
      {groups.hosting || services.length > 0 ? (
        <section className="settings__group">
          <GroupHeader label="Service modules" count={services.length} action={install} />
          <List label="Service modules">
            {/* The services module's own switch: whether this server runs service modules at all. */}
            {groups.hosting ? row(groups.hosting, "Service hosting") : null}
            {services.map((module) => row(module))}
          </List>
          {services.length === 0 ? (
            <p className="settings__group-empty">
              None installed. A service module runs next to the server and adds its own pages, operations and permissions.
            </p>
          ) : null}
        </section>
      ) : null}
      {isAdmin && hosting ? (
        // Remounted, so read again, whenever the installed service modules change.
        <Addons key={serviceKey} onInstalled={() => void changed()} />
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
      {updating && serviceInfo[updating.module.id] ? (
        <UpdateDialog
          module={updating.module}
          name={updating.name}
          facts={serviceInfo[updating.module.id] as ServiceFacts}
          onClose={() => {
            setUpdating(null);
            // An update that failed may have left the module in another state.
            void reloadFacts();
          }}
          onDone={(updated) => {
            setUpdating(null);
            toast(outcome(updating.module.id, updating.name, updated, `updated${updated?.version ? ` to version ${updated.version}` : ""}`));
            void Promise.all([changed(), reloadFacts()]);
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
