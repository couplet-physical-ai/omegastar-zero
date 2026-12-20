// Drive for admins: install the file engine, turn it on and off, its settings, and taking it away.
// Also the sync apps page every person sees: the address for the desktop and phone apps, and app tokens.
import { type ReactNode, useEffect, useState } from "react";

import { useLoad } from "../../shell/useLoad";
import {
  Button,
  CopyField,
  FormDialog,
  PeoplePicker,
  Skeleton,
  StatusDot,
  Switch,
  TextField,
  type Tone,
  useForm,
  useToast,
} from "../../ui";
import { driveApi, errorText } from "./api";
import { engineName, formatBytes, formatDate, plural } from "./format";
import { Confirm, ErrorLine } from "./parts";
import type { DriveAppToken, DriveHandover, DriveSettings, DriveStatus } from "./types";

/** How often the page asks again while an install or removal runs; tests shorten it. */
export const adminTiming = { pollMs: 2000 };
const GIB = 1024 ** 3;

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="drive-section" aria-label={title}>
      <h2 className="drive-subhead">{title}</h2>
      {children}
    </section>
  );
}

function Facts({ rows }: { rows: ReadonlyArray<[string, ReactNode]> }) {
  return (
    <dl className="drive-kv">
      {rows.map(([key, value]) => (
        <div key={key} className="drive-kv__row">
          <dt>{key}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function stateOf(status: DriveStatus): { label: string; tone: Tone } {
  if (status.busy || status.phase === "installing") return { label: "Working", tone: "warn" };
  if (status.phase === "failed") return { label: "Install failed", tone: "error" };
  if (status.phase === "absent") return { label: "Not installed", tone: "neutral" };
  if (!status.enabled) return { label: "Turned off", tone: "neutral" };
  return status.ready ? { label: "Ready", tone: "ok" } : { label: "Starting", tone: "warn" };
}

function Install({ status, onStatus }: { status: DriveStatus; onStatus: (status: DriveStatus) => void }) {
  const form = useForm({
    formKey: null,
    initial: { size: String(status.storage.size_gib || 100) },
    rules: { size: { label: "Space for files", required: true, min: 1, format: "integer" as const } },
    serverFields: { size_gib: "size" },
    onSubmit: (values: { size: string }) => driveApi.adminInstall({ size_gib: Number(values.size) }),
    onSuccess: onStatus,
  });
  return (
    <form {...form.formProps} className="drive-stack drive-install">
      <p>Drive keeps files on this server. Installing pulls the file engine and takes a few minutes.</p>
      {status.phase === "failed" && status.message ? <ErrorLine>The last install stopped: {status.message}</ErrorLine> : null}
      <TextField name="size" type="number" inputMode="numeric" min={1} label="Space for files, in GiB" hint="The volume the engine keeps files on. It can grow later." form={form} />
      <div>
        <Button type="submit" variant="primary" busy={form.submitting}>
          {status.phase === "failed" ? "Try the install again" : "Install Drive"}
        </Button>
      </div>
    </form>
  );
}

function SettingsForm({ onSaved }: { onSaved: () => void }) {
  const loaded = useLoad(() => driveApi.adminSettings(), "settings");
  if (!loaded.data) {
    if (loaded.error) return <ErrorLine onRetry={loaded.reload}>The Drive settings did not load. {errorText(loaded.error)}</ErrorLine>;
    return <Skeleton height={120} />;
  }
  return <SettingsFields settings={loaded.data} onSaved={onSaved} />;
}

function SettingsFields({ settings, onSaved }: { settings: DriveSettings; onSaved: () => void }) {
  const toast = useToast();
  const form = useForm({
    formKey: null,
    initial: {
      quota: settings.default_quota ? String(Math.round((settings.default_quota / GIB) * 10) / 10) : "",
      backups: settings.backup_dir ?? "",
    },
    rules: { quota: { label: "Space per person", min: 0.1 } },
    serverFields: { default_quota: "quota", backup_dir: "backups" },
    onSubmit: (values: { quota: string; backups: string }) =>
      driveApi.adminSetSettings({
        default_quota: values.quota.trim() ? Math.round(Number(values.quota) * GIB) : null,
        backup_dir: values.backups.trim() || null,
      }),
    onSuccess: () => {
      toast({ message: "Drive settings saved", tone: "ok" });
      onSaved();
    },
  });
  return (
    <form {...form.formProps} className="drive-stack drive-install">
      <TextField name="quota" type="number" inputMode="decimal" min={0.1} step="any" label="Space per person, in GiB" hint="For each new person's own drive. Leave empty for no limit." form={form} />
      <TextField name="backups" label="Backups folder" hint="A folder on the server, for example on the data disk next to Drive's files. Leave empty for the server's backups folder." form={form} />
      <div>
        <Button type="submit" size="sm" busy={form.submitting}>
          Save
        </Button>
      </div>
    </form>
  );
}

/** `/drive/admin` for people with `drive:admin`. */
export function AdminPage({ onChanged }: { onChanged: () => void }) {
  const toast = useToast();
  const [round, setRound] = useState(0);
  const loaded = useLoad(() => driveApi.adminStatus(), `status/${round}`);
  const [status, setStatus] = useState<DriveStatus | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<"remove" | "purge" | "rotate" | null>(null);
  const current = status ?? loaded.data ?? null;
  const working = Boolean(current && (current.busy || current.phase === "installing"));

  useEffect(() => {
    if (!working) return undefined;
    const timer = setInterval(() => {
      driveApi.adminStatus().then(
        (next) => {
          setStatus(next);
          if (!next.busy && next.phase !== "installing") onChanged();
        },
        () => undefined,
      );
    }, adminTiming.pollMs);
    return () => clearInterval(timer);
  }, [working, onChanged]);

  if (!current) {
    if (loaded.error) return <ErrorLine onRetry={loaded.reload}>The Drive status did not load. {errorText(loaded.error)}</ErrorLine>;
    return <Skeleton height={120} />;
  }

  const act = async (name: string, work: () => Promise<DriveStatus>, done: string) => {
    setBusy(name);
    try {
      setStatus(await work());
      toast({ message: done, tone: "ok" });
      onChanged();
    } catch (failure) {
      toast({ message: "That did not work", hint: errorText(failure), tone: "error" });
    } finally {
      setBusy(null);
    }
  };
  const state = stateOf(current);
  const installed = current.phase === "installed";
  return (
    <div className="drive-body drive-admin">
      <Section title="File engine">
        <Facts
          rows={[
            ["State", <StatusDot key="state" tone={state.tone} label={state.label} />],
            ["Engine", engineName(current.image)],
            ...(current.phase === "absent"
              ? []
              : ([
                  ["Files", current.storage.used !== null ? `${formatBytes(current.storage.used)}` : "Not counted yet"],
                  ["Free space", current.storage.free !== null ? formatBytes(current.storage.free) : "Not known"],
                  ["Volume", `${current.storage.size_gib} GiB${current.storage.storage_class ? ` on ${current.storage.storage_class}` : ""}`],
                  ["People with Drive", plural(current.people, "person", "people")],
                  ["Sync address", current.sync_url ?? "Not set yet"],
                ] as [string, ReactNode][])),
          ]}
        />
        {current.message && current.phase !== "failed" ? <p className="drive-muted">{current.message}</p> : null}
        {installed ? (
          <div className="drive-actions">
            <span className="drive-switch">
              <Switch
                checked={current.enabled}
                disabled={busy !== null || working}
                label="Drive turned on"
                id="drive-admin-on"
                onChange={(on) => void act("toggle", on ? driveApi.adminEnable : driveApi.adminDisable, on ? "Drive turned on" : "Drive turned off; files stay")}
              />
              <label htmlFor="drive-admin-on">{current.enabled ? "On" : "Off"}</label>
            </span>
            <Button size="sm" busy={busy === "sync"} disabled={working} onClick={() => void act("sync", driveApi.adminSync, "People and roles are up to date")}>
              Update people now
            </Button>
            <Button size="sm" busy={busy === "reconfigure"} disabled={working} onClick={() => void act("reconfigure", driveApi.adminReconfigure, "Settings applied")}>
              Apply settings again
            </Button>
            <Button size="sm" variant="ghost" disabled={working} onClick={() => setConfirm("rotate")}>
              New sign-in secret
            </Button>
          </div>
        ) : working ? (
          <p className="drive-muted" role="status">
            Working on it…
          </p>
        ) : (
          <Install status={current} onStatus={(next) => {
            setStatus(next);
            onChanged();
          }} />
        )}
      </Section>
      {installed ? (
        <Section title="Settings">
          <SettingsForm onSaved={() => setRound((n) => n + 1)} />
        </Section>
      ) : null}
      <PendingHandovers working={working} installed={installed} />
      {current.phase !== "absent" ? (
        <Section title="Take Drive away">
          <p className="drive-muted">Removing stops the engine and keeps the files, so a later install finds them again. Deleting all data removes the files too.</p>
          <div className="drive-actions">
            <Button size="sm" disabled={working} onClick={() => setConfirm("remove")}>
              Remove the engine
            </Button>
            <Button size="sm" variant="danger" disabled={working} onClick={() => setConfirm("purge")}>
              Delete all Drive data…
            </Button>
          </div>
        </Section>
      ) : null}
      {confirm === "remove" ? (
        <Confirm
          title="Remove the file engine?"
          confirm="Remove"
          danger
          onClose={() => setConfirm(null)}
          onConfirm={async () => {
            setStatus(await driveApi.adminRemove());
            setConfirm(null);
            onChanged();
          }}
        >
          <p>Drive stops for everyone. Files, shares and links stay on the server and come back with a later install.</p>
        </Confirm>
      ) : null}
      {confirm === "rotate" ? (
        <Confirm
          title="Make a new sign-in secret?"
          confirm="Make a new secret"
          onClose={() => setConfirm(null)}
          onConfirm={async () => {
            setStatus(await driveApi.adminRotate());
            setConfirm(null);
            toast({ message: "New secret in place; the engine restarts", tone: "ok" });
          }}
        >
          <p>The engine restarts with a new secret. Drive is away for a minute.</p>
        </Confirm>
      ) : null}
      {confirm === "purge" ? <PurgeDialog onClose={() => setConfirm(null)} onDone={(next) => {
        setStatus(next);
        setConfirm(null);
        onChanged();
      }} /> : null}
    </div>
  );
}

/**
 * Files of people deleted while Drive could not hand them over (it was off, starting or failing): they wait here
 * until an admin hands them to someone or discards them.
 */
function PendingHandovers({ working, installed }: { working: boolean; installed: boolean }) {
  const [round, setRound] = useState(0);
  const loaded = useLoad(() => driveApi.pendingHandovers(), `pending/${round}`);
  const [giving, setGiving] = useState<DriveHandover | null>(null);
  const [discarding, setDiscarding] = useState<DriveHandover | null>(null);
  const toast = useToast();
  const list = loaded.data?.items ?? [];
  if (!list.length && !loaded.error) return null;
  return (
    <Section title="Files waiting for someone">
      <p className="drive-muted">These people were deleted when their files could not be handed over. Their files are kept until you hand them to someone or discard them.</p>
      {installed ? null : <p>Install Drive to hand these over.</p>}
      {loaded.error && !loaded.data ? <ErrorLine onRetry={loaded.reload}>{errorText(loaded.error)}</ErrorLine> : null}
      <ul className="drive-share-list">
        {list.map((handover) => (
          <li key={handover.id} className="drive-share-row">
            <span className="drive-share-row__who">
              <span className="drive-name">{handover.leaver_name}</span>
              <span className="drive-muted drive-small">
                Deleted {formatDate(handover.created_at)}
                {handover.reason ? ` · ${handover.reason}` : ""}
              </span>
            </span>
            <span className="drive-actions">
              <Button size="sm" disabled={working || !installed} onClick={() => setGiving(handover)}>
                Hand over…
              </Button>
              <Button size="sm" variant="ghost" icon="trash" disabled={working || !installed} onClick={() => setDiscarding(handover)} aria-label={`Discard ${handover.leaver_name}'s files`}>
                Discard
              </Button>
            </span>
          </li>
        ))}
      </ul>
      {giving ? (
        <GiveDialog
          handover={giving}
          onClose={() => setGiving(null)}
          onDone={(done) => {
            setGiving(null);
            setRound((n) => n + 1);
            toast({ message: done.receiver_name ? `${done.leaver_name}'s files went to ${done.receiver_name}` : `${done.leaver_name} had no files`, tone: "ok" });
          }}
        />
      ) : null}
      {discarding ? (
        <Confirm
          title={`Discard ${discarding.leaver_name}'s files?`}
          confirm="Discard"
          danger
          onClose={() => setDiscarding(null)}
          onConfirm={async () => {
            await driveApi.deleteHandover(discarding.id);
            setDiscarding(null);
            setRound((n) => n + 1);
          }}
        >
          <p>Their drive and every file in it are deleted for good.</p>
        </Confirm>
      ) : null}
    </Section>
  );
}

function GiveDialog({ handover, onClose, onDone }: { handover: DriveHandover; onClose: () => void; onDone: (done: DriveHandover) => void }) {
  const [picked, setPicked] = useState<string[]>([]);
  const form = useForm({
    formKey: null,
    initial: {},
    serverFields: { receiver: "receiver" },
    onSubmit: () => driveApi.assignHandover(handover.id, picked[0] ?? ""),
    onSuccess: onDone,
  });
  return (
    <FormDialog form={form} title={`Hand over ${handover.leaver_name}'s files`} submit="Hand over" onClose={onClose} description="A folder named after them, with all their files, goes to the top of this person's drive.">
      <PeoplePicker value={picked} onChange={setPicked} multiple={false} label="Who receives them" exclude={new Set([handover.leaver_id])} />
    </FormDialog>
  );
}

function PurgeDialog({ onClose, onDone }: { onClose: () => void; onDone: (status: DriveStatus) => void }) {
  const form = useForm({ formKey: null, initial: {}, onSubmit: () => driveApi.adminPurge(), onSuccess: onDone });
  return (
    <FormDialog form={form} danger title="Delete all Drive data?" submit="Delete everything" onClose={onClose} confirm={{ text: "drive" }} description="This cannot be undone.">
      <p>The engine, every person's files, shared drives, versions, shares, links, comments and hand-overs are deleted for good.</p>
    </FormDialog>
  );
}

function NewToken({ onClose, onMade }: { onClose: () => void; onMade: (token: DriveAppToken) => void }) {
  const form = useForm({
    formKey: null,
    initial: { label: "", days: "30" },
    rules: { label: { label: "Name", maxLength: 100 }, days: { label: "Days", required: true, min: 1, max: 365, format: "integer" as const } },
    serverFields: { expires_in_days: "days" },
    onSubmit: (values: { label: string; days: string }) => driveApi.createAppToken({ label: values.label.trim() || null, expires_in_days: Number(values.days) }),
    onSuccess: onMade,
  });
  return (
    <FormDialog form={form} title="New app token" submit="Make token" onClose={onClose}>
      <TextField name="label" label="Name" hint="Where you use it, such as a server or a laptop." autoComplete="off" />
      <TextField name="days" type="number" inputMode="numeric" min={1} max={365} label="Works for, in days" />
    </FormDialog>
  );
}

/** `/drive/sync`: the address for the desktop and phone apps, and app tokens for command-line sync. */
export function SyncPage() {
  const [round, setRound] = useState(0);
  const info = useLoad(() => driveApi.sync(), "sync");
  const tokens = useLoad(() => driveApi.appTokens(), `tokens/${round}`);
  const [making, setMaking] = useState(false);
  const [made, setMade] = useState<DriveAppToken | null>(null);
  const [removing, setRemoving] = useState<DriveAppToken | null>(null);
  const list = tokens.data?.items ?? [];
  return (
    <div className="drive-body drive-admin">
      <Section title="Desktop and phone apps">
        {info.error && !info.data ? <ErrorLine onRetry={info.reload}>{errorText(info.error)}</ErrorLine> : null}
        {!info.data && !info.error ? <Skeleton height={60} /> : null}
        {info.data ? (
          info.data.url ? (
            <div className="drive-stack">
              <p>Install the OpenCloud desktop or phone app, then enter this address and sign in with your usual account. Your files sync both ways.</p>
              <CopyField text={info.data.url} label="Server address for the apps" />

            </div>
          ) : (
            <p className="drive-muted">{info.data.needs_domain ? "Sync apps need the server to have a domain name. Ask an admin to set one." : "Sync apps are not ready yet."}</p>
          )
        ) : null}
      </Section>
      <Section title="App tokens">
        <p className="drive-muted">For command-line sync, which cannot sign in through the browser: use your user name and a token as the password.</p>
        {info.data?.username ? <p className="drive-small">Your user name: <code className="drive-mono">{info.data.username}</code></p> : null}
        {tokens.error && !tokens.data ? <ErrorLine onRetry={tokens.reload}>{errorText(tokens.error)}</ErrorLine> : null}
        {made?.token ? (
          <div className="drive-stack">
            <p>Copy the token now. It is not shown again.</p>
            <CopyField text={made.token} label="New app token" />
          </div>
        ) : null}
        {list.length ? (
          <ul className="drive-share-list">
            {list.map((token) => (
              <li key={token.id} className="drive-share-row">
                <span className="drive-share-row__who">
                  <span className="drive-name">{token.label || "App token"}</span>
                  <span className="drive-muted drive-small">
                    Made {formatDate(token.created_at)}
                    {token.expires_at ? ` · works until ${formatDate(token.expires_at)}` : ""}
                  </span>
                </span>
                <Button size="sm" variant="ghost" icon="trash" onClick={() => setRemoving(token)} aria-label={`Delete ${token.label || "app token"}`}>
                  Delete
                </Button>
              </li>
            ))}
          </ul>
        ) : tokens.data ? (
          <p className="drive-muted">No app tokens yet. Make one with New app token when a script or another app needs to reach Drive.</p>
        ) : null}
        <div>
          <Button size="sm" icon="plus" onClick={() => setMaking(true)}>
            New app token
          </Button>
        </div>
      </Section>
      {making ? (
        <NewToken
          onClose={() => setMaking(false)}
          onMade={(token) => {
            setMaking(false);
            setMade(token);
            setRound((n) => n + 1);
          }}
        />
      ) : null}
      {removing ? (
        <Confirm
          title={`Delete ${removing.label || "this app token"}?`}
          confirm="Delete"
          danger
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            await driveApi.deleteAppToken(removing.id);
            setRemoving(null);
            if (made?.id === removing.id) setMade(null);
            setRound((n) => n + 1);
          }}
        >
          <p>Sync that uses it stops working.</p>
        </Confirm>
      ) : null}
    </div>
  );
}
