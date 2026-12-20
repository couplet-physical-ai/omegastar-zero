import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { ApiError } from "../../api/client";
import { Link } from "../../shell/router";
import {
  Button,
  CopyButton,
  Dialog,
  fieldAria,
  type FieldBinding,
  FieldLabel,
  Form,
  FormField,
  formKey,
  Input,
  readDraft,
  SecretField,
  Skeleton,
  Spinner,
  StatusDot,
  SubmitButton,
  Switch,
  TextField,
  useForm,
  useToast,
} from "../../ui";
import { pveApi, type HostTest } from "./api";
import { errorText, keys, useHosts, useSettings } from "./data";
import { ago } from "./format";
import { LoadError, Section, useNow } from "./parts";
import { nodePath } from "./routes";
import { hostRules, hostServerCodes, hostServerFields, type HostValues, settingsRules, settingsServerFields, type SettingsValues } from "./rules";
import type { EnrollCode, Host, PveSettings } from "./types";

const hostTone = (status: string) => (status === "ok" ? "ok" : status === "unreachable" ? "error" : "neutral");
const hostWord = (status: string) => (status === "ok" ? "Connected" : status === "unreachable" ? "Unreachable" : status === "pending" ? "Waiting for the first poll" : status);

export function minutesLeft(expires: string, now: number): number {
  // Rounded, so a 30-minute code reads 30 min and not 31 while its first seconds pass.
  return Math.max(0, Math.round((Date.parse(expires) - now) / 60000));
}

/** The one-line enroll command, then a live wait that turns into "Added <node>" once the host has run it. */
const ADDRESS_KEY = formKey("proxmox", "enroll-address");

export function EnrollPanel({ autoStart = false, onAdded }: { autoStart?: boolean; onAdded?: (host: Host) => void }) {
  const client = useQueryClient();
  const [code, setCode] = useState<EnrollCode | null>(null);
  const [otherAddress, setOtherAddress] = useState(() => readDraft(ADDRESS_KEY) !== null);
  const [added, setAdded] = useState<Host | null>(null);
  const known = useRef<ReadonlySet<string> | null>(null);
  const waiting = code !== null && added === null;
  const hosts = useHosts(waiting);
  const now = useNow(10_000);
  const started = (next: EnrollCode) => {
    known.current = new Set((client.getQueryData<Host[]>(keys.hosts) ?? hosts.data ?? []).map((host) => host.id));
    setAdded(null);
    setCode(next);
  };
  const addressForm = useForm({
    formKey: ADDRESS_KEY,
    initial: { address: "" },
    rules: { address: { label: "Address", required: true } },
    onSubmit: (values: { address: string }) => pveApi.enrollCode(values.address.trim()),
    onSuccess: started,
  });
  const create = useMutation({
    mutationFn: () => pveApi.enrollCode(addressForm.values.address.trim() || undefined),
    onSuccess: started,
    onError: (error) => {
      if (error instanceof ApiError && error.code === "invalid_address") {
        setOtherAddress(true);
        addressForm.fail(error);
      }
    },
  });
  const autoStarted = useRef(false);
  useEffect(() => {
    if (autoStart && !autoStarted.current) {
      autoStarted.current = true;
      create.mutate();
    }
  }, [autoStart, create]);
  useEffect(() => {
    if (!waiting || !hosts.data || !known.current) return;
    const fresh = hosts.data.find((host) => !known.current?.has(host.id));
    if (fresh) {
      setAdded(fresh);
      void client.invalidateQueries({ queryKey: keys.overview });
      void client.invalidateQueries({ queryKey: keys.guests });
      void client.invalidateQueries({ queryKey: keys.storage });
      onAdded?.(fresh);
    }
  }, [waiting, hosts.data, client, onAdded]);

  const expired = code ? minutesLeft(code.expires_at, now) === 0 : false;
  const addressError = create.error instanceof ApiError && create.error.code === "invalid_address";
  return (
    <div className="pve-enroll">
      <p className="pve-enroll__lead">
        Run this as root on any Proxmox node. It creates a read-only API user and token on the host and sends them here; every node of a cluster joins at
        once.
      </p>
      {create.error && !addressError ? <LoadError text={errorText(create.error)} onRetry={() => create.mutate()} /> : null}
      {!code ? (
        <div>
          <Button variant="primary" icon="terminal" busy={create.isPending} onClick={() => create.mutate()}>
            Create enroll command
          </Button>
        </div>
      ) : (
        <>
          <div className="pve-command">
            <code className="pve-command__text" aria-label="Enroll command">
              {code.command}
            </code>
            <CopyButton text={code.command} label="Copy command" />
          </div>
          {otherAddress ? (
            <Form form={addressForm} className="pve-enroll__address" summary="never">
              <TextField
                name="address"
                label="Hosts reach this server at"
                hint="An address or name with its port, as the Proxmox nodes see it"
                mono
                placeholder="10.0.0.5:7443"
                autoComplete="off"
              />
              <SubmitButton variant="default" busy={create.isPending}>
                Update command
              </SubmitButton>
            </Form>
          ) : (
            <button type="button" className="pve-link-btn" onClick={() => setOtherAddress(true)}>
              The hosts reach this server at another address?
            </button>
          )}
          <div className="pve-enroll__state" aria-live="polite">
            {added ? (
              <>
                <StatusDot tone="ok" label={`Added ${added.nodes.join(", ") || added.name}`} />
                {added.nodes[0] ? <Link to={nodePath(`${added.name}/${added.nodes[0]}`)}>Open {added.nodes[0]}</Link> : null}
                <button type="button" className="pve-link-btn" onClick={() => create.mutate()}>
                  Add another host
                </button>
              </>
            ) : expired ? (
              <>
                <StatusDot tone="warn" label="This command expired" />
                <button type="button" className="pve-link-btn" onClick={() => create.mutate()}>
                  Create a new one
                </button>
              </>
            ) : (
              <>
                <Spinner size={14} label="Waiting" />
                <span>Waiting for the host to run it…</span>
                <span className="pve-muted pve-num">expires in {minutesLeft(code.expires_at, now)} min</span>
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}

const HOST_START: HostValues = { url: "", tokenId: "", tokenSecret: "", fingerprint: "" };

/** Adding a host by its address and an API token made by hand. The token secret never goes into the draft. */
export function ManualForm({ onAdded }: { onAdded?: (host: Host) => void }) {
  const client = useQueryClient();
  const toast = useToast();
  const form = useForm({
    formKey: formKey("proxmox", "add-host"),
    initial: HOST_START,
    rules: hostRules,
    secret: ["tokenSecret"],
    serverFields: hostServerFields,
    serverCodes: hostServerCodes,
    afterSuccess: "reset",
    onSubmit: (values: HostValues) =>
      pveApi.addHost({
        url: values.url.trim(),
        token_id: values.tokenId.trim(),
        token_secret: values.tokenSecret,
        ...(values.fingerprint.trim() ? { fingerprint: values.fingerprint.trim() } : {}),
      }),
    onSuccess: (host) => {
      void client.invalidateQueries({ queryKey: keys.all });
      toast({ message: `Added ${host.nodes.join(", ") || host.name}`, tone: "ok" });
      onAdded?.(host);
    },
  });
  return (
    <Form form={form} className="pve-form" aria-label="Add a host by hand">
      <TextField name="url" label="Address" hint="The host's web interface, port 8006" mono placeholder="https://pve1.lan:8006" autoComplete="off" />
      <div className="pve-form__row">
        <TextField name="tokenId" label="Token id" hint="user@realm!name" mono placeholder="omz@pve!omz" autoComplete="off" />
        <SecretField name="tokenSecret" label="Token secret" autoComplete="off" />
      </div>
      <TextField
        name="fingerprint"
        label="Certificate fingerprint"
        hint="SHA-256, optional. Left empty, the certificate the host shows now is pinned."
        mono
        placeholder="AB:CD:…"
        autoComplete="off"
      />
      <div>
        <SubmitButton variant="default">Add host</SubmitButton>
      </div>
    </Form>
  );
}

function TestResult({ result }: { result: HostTest | Error }) {
  if (result instanceof Error) return <StatusDot tone="error" label={errorText(result)} />;
  if (!result.ok) return <StatusDot tone="error" label={result.error ?? "Could not reach the host"} />;
  const nodes = result.nodes ?? [];
  const where = result.cluster ? `cluster ${result.cluster}, ` : "";
  return <StatusDot tone="ok" label={`Reached Proxmox VE ${result.version ?? ""} · ${where}${nodes.length} node${nodes.length === 1 ? "" : "s"}`.replace("VE  ·", "VE ·")} />;
}

function HostRow({ host, onRemove }: { host: Host; onRemove: (host: Host) => void }) {
  const [result, setResult] = useState<HostTest | Error | null>(null);
  const now = useNow();
  const test = useMutation({
    mutationFn: () => pveApi.testHost(host.id),
    onSuccess: setResult,
    onError: (error: Error) => setResult(error),
  });
  return (
    <li className="pve-host">
      <div className="pve-host__main">
        <div className="pve-host__title">
          <StatusDot tone={hostTone(host.status)} label={<span className="pve-sr">{hostWord(host.status)}</span>} />
          <span className="pve-host__name">{host.cluster ? `${host.cluster} cluster` : host.name}</span>
          <span className="pve-muted">{hostWord(host.status)}</span>
        </div>
        <div className="pve-host__meta pve-muted">
          <span className="pve-num pve-break">{host.url}</span>
          <span>
            {host.nodes.length} node{host.nodes.length === 1 ? "" : "s"}: {host.nodes.join(", ")}
          </span>
          <span>seen {ago(host.last_seen, now)}</span>
          <span>added {ago(host.added_at, now)}</span>
          {host.token_id ? <span className="pve-num">{host.token_id}</span> : null}
        </div>
        {host.last_error ? <p className="pve-host__error">{host.last_error}</p> : null}
        {result ? (
          <div className="pve-host__result" aria-live="polite">
            <TestResult result={result} />
          </div>
        ) : null}
      </div>
      <div className="pve-host__actions">
        <Button size="sm" busy={test.isPending} onClick={() => test.mutate()}>
          Test
        </Button>
        <Button size="sm" variant="danger" onClick={() => onRemove(host)}>
          Remove
        </Button>
      </div>
    </li>
  );
}

export function HostList() {
  const hosts = useHosts();
  const client = useQueryClient();
  const toast = useToast();
  const [removing, setRemoving] = useState<Host | null>(null);
  const remove = useMutation({
    mutationFn: (host: Host) => pveApi.removeHost(host.id),
    onSuccess: (_, host) => {
      setRemoving(null);
      void client.invalidateQueries({ queryKey: keys.all });
      toast({ message: `Removed ${host.cluster ?? host.name}`, hint: "Its token stays on the host until you run the enroll script with --remove there.", tone: "ok" });
    },
  });
  if (hosts.error && !hosts.data) return <LoadError text={errorText(hosts.error)} onRetry={() => void hosts.refetch()} />;
  if (!hosts.data) return <Skeleton height={96} />;
  if (!hosts.data.length) return <p className="pve-muted pve-none">No Proxmox hosts yet.</p>;
  return (
    <>
      <ul className="pve-hosts" aria-label="Proxmox hosts">
        {hosts.data.map((host) => (
          <HostRow key={host.id} host={host} onRemove={setRemoving} />
        ))}
      </ul>
      <Dialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={`Remove ${removing?.cluster ? `the ${removing.cluster} cluster` : (removing?.name ?? "")}?`}
        footer={
          <>
            <Button onClick={() => setRemoving(null)}>Cancel</Button>
            <Button variant="danger" busy={remove.isPending} onClick={() => removing && remove.mutate(removing)}>
              Remove
            </Button>
          </>
        }
      >
        <p>
          Its {removing?.nodes.length ?? 0} {removing?.nodes.length === 1 ? "node leaves every Proxmox view and stops" : "nodes leave every Proxmox view and stop"} raising alerts. History stays on the hosts. To delete the API user
          there too, run the enroll script with <code>--remove</code> on the host.
        </p>
        {remove.error ? <LoadError text={errorText(remove.error)} /> : null}
      </Dialog>
    </>
  );
}

const asPercent = (fraction: number) => String(Math.round(fraction * 100));

const toValues = (settings: PveSettings): SettingsValues => ({
  cpu: asPercent(settings.thresholds.cpu),
  mem: asPercent(settings.thresholds.mem),
  storage: asPercent(settings.thresholds.storage),
  sustain: String(Math.round(settings.thresholds.sustain_s / 60)),
  poll: String(settings.poll_s),
  notify: settings.notify,
});

const toSettings = (values: SettingsValues): PveSettings => ({
  poll_s: Number(values.poll),
  thresholds: {
    cpu: Number(values.cpu) / 100,
    mem: Number(values.mem) / 100,
    storage: Number(values.storage) / 100,
    sustain_s: Number(values.sustain) * 60,
  },
  notify: values.notify,
});

function UnitField({ name, label, hint, unit, min, max }: { name: keyof SettingsValues; label: string; hint: string; unit: string; min: number; max: number }) {
  return (
    <FormField name={name} label={label} hint={hint}>
      {(field) => (
        <span className="pve-unit">
          <Input
            id={field.id}
            name={field.name}
            type="number"
            inputMode="numeric"
            min={min}
            max={max}
            step={1}
            mono
            value={String(field.value)}
            onChange={(event) => field.onChange(event.target.value)}
            onBlur={field.onBlur}
            {...fieldAria(field)}
          />
          <span className="pve-muted">{unit}</span>
        </span>
      )}
    </FormField>
  );
}

export function ThresholdsForm() {
  const settings = useSettings();
  if (settings.error && !settings.data) return <LoadError text={errorText(settings.error)} onRetry={() => void settings.refetch()} />;
  if (!settings.data) return <Skeleton height={120} />;
  return <ThresholdsEditor settings={settings.data} />;
}

function ThresholdsEditor({ settings }: { settings: PveSettings }) {
  const client = useQueryClient();
  const toast = useToast();
  const form = useForm({
    formKey: formKey("proxmox", "settings"),
    initial: toValues(settings),
    rules: settingsRules,
    serverFields: settingsServerFields,
    // Settings saved elsewhere show here until this person changes something.
    followInitial: true,
    onSubmit: (values: SettingsValues) => pveApi.saveSettings(toSettings(values)),
    onSuccess: (next) => {
      client.setQueryData(keys.settings, next);
      toast({ message: "Alert settings saved", tone: "ok" });
    },
  });
  const notify = form.field("notify");
  return (
    <Form form={form} className="pve-form" aria-label="Alert settings">
      <div className="pve-form__row pve-form__row--3">
        <UnitField name="cpu" label="CPU" hint="A node above this for the time below raises an alert" unit="%" min={1} max={100} />
        <UnitField name="mem" label="Memory" hint="Used memory on a node" unit="%" min={1} max={100} />
        <UnitField name="storage" label="Storage" hint="Any storage, pool or root disk" unit="%" min={1} max={100} />
      </div>
      <div className="pve-form__row pve-form__row--3">
        <UnitField name="sustain" label="For at least" hint="Short spikes stay quiet" unit="min" min={0} max={1440} />
        <UnitField name="poll" label="Check every" hint="How often each host is asked" unit="s" min={2} max={300} />
        <div className="ui-field">
          {/* The shared label takes an untyped binding; a FieldBinding<boolean> does not fit it because of its onChange. */}
          <FieldLabel field={notify as unknown as FieldBinding}>Notify admins</FieldLabel>
          <span className="pve-inline">
            <Switch id={notify.id} checked={notify.value} onChange={notify.onChange} label="Notify admins when an alert opens or clears" />
            <span className="pve-muted">{notify.value ? "When an alert opens or clears" : "Off"}</span>
          </span>
        </div>
      </div>
      <div className="pve-form__actions">
        <SubmitButton disabled={!form.dirty}>Save</SubmitButton>
        {form.dirty ? (
          <Button onClick={form.discard} disabled={form.submitting}>
            Discard
          </Button>
        ) : null}
      </div>
    </Form>
  );
}

/** Settings › Proxmox: add hosts, the hosts list, and alert thresholds. */
export function ProxmoxSettingsPanel() {
  const [manual, setManual] = useState(false);
  return (
    <div className="pve-settings">
      <Section id="pve-set-add" title="Add a Proxmox host">
        <EnrollPanel />
        <button type="button" className="pve-link-btn" aria-expanded={manual} onClick={() => setManual((value) => !value)}>
          {manual ? "Hide the manual form" : "Or add one by hand with an API token"}
        </button>
        {manual ? <ManualForm /> : null}
      </Section>
      <Section id="pve-set-hosts" title="Hosts">
        <HostList />
      </Section>
      <Section id="pve-set-alerts" title="Alerts">
        <ThresholdsForm />
      </Section>
    </div>
  );
}

/** The page bar's "Add host": the enroll command in a dialog, with the manual form one click away. */
export function AddHostDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [manual, setManual] = useState(false);
  return (
    <Dialog open={open} onClose={onClose} title="Add a Proxmox host" wide>
      {open ? (
        <div className="pve-stack pve-stack--tight">
          <EnrollPanel autoStart />
          <button type="button" className="pve-link-btn" aria-expanded={manual} onClick={() => setManual((value) => !value)}>
            {manual ? "Hide the manual form" : "Or add one by hand with an API token"}
          </button>
          {manual ? <ManualForm /> : null}
          <p className="pve-muted">
            Hosts, thresholds and notifications live in <Link to="/settings/proxmox">Settings › Proxmox</Link>.
          </p>
        </div>
      ) : null}
    </Dialog>
  );
}
