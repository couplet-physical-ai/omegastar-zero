import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";

import { ApiError } from "../../api/client";
import { Link } from "../../shell/router";
import { Button, CopyButton, Dialog, Field, Input, Skeleton, Spinner, StatusDot, Switch, useToast } from "../../ui";
import { pveApi, type HostTest } from "./api";
import { errorText, keys, useHosts, useSettings } from "./data";
import { ago } from "./format";
import { LoadError, Section, useNow } from "./parts";
import { nodePath } from "./routes";
import type { EnrollCode, Host, PveSettings } from "./types";

const hostTone = (status: string) => (status === "ok" ? "ok" : status === "unreachable" ? "error" : "neutral");
const hostWord = (status: string) => (status === "ok" ? "Connected" : status === "unreachable" ? "Unreachable" : status === "pending" ? "Waiting for the first poll" : status);

function minutesLeft(expires: string, now: number): number {
  return Math.max(0, Math.ceil((Date.parse(expires) - now) / 60000));
}

/** The one-line enroll command, then a live wait that turns into "Added <node>" once the host has run it. */
export function EnrollPanel({ autoStart = false, onAdded }: { autoStart?: boolean; onAdded?: (host: Host) => void }) {
  const client = useQueryClient();
  const [code, setCode] = useState<EnrollCode | null>(null);
  const [address, setAddress] = useState("");
  const [otherAddress, setOtherAddress] = useState(false);
  const [added, setAdded] = useState<Host | null>(null);
  const known = useRef<ReadonlySet<string> | null>(null);
  const waiting = code !== null && added === null;
  const hosts = useHosts(waiting);
  const now = useNow(10_000);
  const create = useMutation({
    mutationFn: () => pveApi.enrollCode(address.trim() || undefined),
    onSuccess: (next) => {
      known.current = new Set((client.getQueryData<Host[]>(keys.hosts) ?? hosts.data ?? []).map((host) => host.id));
      setAdded(null);
      setCode(next);
    },
  });
  const started = useRef(false);
  useEffect(() => {
    if (autoStart && !started.current) {
      started.current = true;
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
  const addressError = create.error instanceof ApiError && create.error.code === "invalid_address" ? create.error.message : undefined;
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
            <form
              className="pve-enroll__address"
              onSubmit={(event) => {
                event.preventDefault();
                create.mutate();
              }}
            >
              <Field label="Hosts reach this server at" hint="An address or name with its port, as the Proxmox nodes see it" error={addressError}>
                {(id) => <Input id={id} mono value={address} onChange={(event) => setAddress(event.target.value)} placeholder="10.0.0.5:7443" autoComplete="off" />}
              </Field>
              <Button type="submit" busy={create.isPending} disabled={!address.trim()}>
                Update command
              </Button>
            </form>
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

/** Adding a host by its address and an API token made by hand. */
export function ManualForm({ onAdded }: { onAdded?: (host: Host) => void }) {
  const client = useQueryClient();
  const toast = useToast();
  const [url, setUrl] = useState("");
  const [tokenId, setTokenId] = useState("");
  const [secret, setSecret] = useState("");
  const [fingerprint, setFingerprint] = useState("");
  const add = useMutation({
    mutationFn: () => pveApi.addHost({ url: url.trim(), token_id: tokenId.trim(), token_secret: secret, ...(fingerprint.trim() ? { fingerprint: fingerprint.trim() } : {}) }),
    onSuccess: (host) => {
      void client.invalidateQueries({ queryKey: keys.all });
      toast({ message: `Added ${host.nodes.join(", ") || host.name}`, tone: "ok" });
      setSecret("");
      onAdded?.(host);
    },
  });
  const fields = add.error instanceof ApiError ? add.error.fields : {};
  const submit = (event: FormEvent) => {
    event.preventDefault();
    add.mutate();
  };
  return (
    <form className="pve-form" onSubmit={submit}>
      <Field label="Address" hint="The host's web interface, port 8006" error={fields.url}>
        {(id) => <Input id={id} mono value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://pve1.lan:8006" autoComplete="off" required />}
      </Field>
      <div className="pve-form__row">
        <Field label="Token id" hint="user@realm!name" error={fields.token_id}>
          {(id) => <Input id={id} mono value={tokenId} onChange={(event) => setTokenId(event.target.value)} placeholder="omz@pve!omz" autoComplete="off" required />}
        </Field>
        <Field label="Token secret" error={fields.token_secret}>
          {(id) => <Input id={id} mono type="password" value={secret} onChange={(event) => setSecret(event.target.value)} autoComplete="off" required />}
        </Field>
      </div>
      <Field label="Certificate fingerprint" hint="SHA-256, optional. Left empty, the certificate the host shows now is pinned." error={fields.fingerprint}>
        {(id) => <Input id={id} mono value={fingerprint} onChange={(event) => setFingerprint(event.target.value)} placeholder="AB:CD:…" autoComplete="off" />}
      </Field>
      {add.error && !Object.keys(fields).length ? <LoadError text={errorText(add.error)} /> : null}
      <div>
        <Button type="submit" busy={add.isPending}>
          Add host
        </Button>
      </div>
    </form>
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
          Its {removing?.nodes.length ?? 0} node{removing?.nodes.length === 1 ? "" : "s"} leave every Proxmox view and stop raising alerts. History stays on the hosts. To delete the API user
          there too, run the enroll script with <code>--remove</code> on the host.
        </p>
        {remove.error ? <LoadError text={errorText(remove.error)} /> : null}
      </Dialog>
    </>
  );
}

const asPercent = (fraction: number) => String(Math.round(fraction * 100));

export function ThresholdsForm() {
  const settings = useSettings();
  const client = useQueryClient();
  const toast = useToast();
  const [draft, setDraft] = useState<PveSettings | null>(null);
  const value = draft ?? settings.data ?? null;
  const save = useMutation({
    mutationFn: (next: PveSettings) => pveApi.saveSettings(next),
    onSuccess: (next) => {
      client.setQueryData(keys.settings, next);
      setDraft(null);
      toast({ message: "Alert settings saved", tone: "ok" });
    },
  });
  const fields = save.error instanceof ApiError ? save.error.fields : {};
  const set = useMemo(
    () => (change: (old: PveSettings) => PveSettings) => setDraft((old) => (old ?? settings.data ? change(structuredClone(old ?? (settings.data as PveSettings))) : old)),
    [settings.data],
  );
  if (settings.error && !settings.data) return <LoadError text={errorText(settings.error)} onRetry={() => void settings.refetch()} />;
  if (!value) return <Skeleton height={120} />;
  const percent = (key: "cpu" | "mem" | "storage", label: string, hint: string) => (
    <Field label={label} hint={hint} error={fields[`thresholds.${key}`]}>
      {(id) => (
        <span className="pve-unit">
          <Input
            id={id}
            type="number"
            min={10}
            max={100}
            step={1}
            mono
            value={asPercent(value.thresholds[key])}
            onChange={(event) => set((old) => ({ ...old, thresholds: { ...old.thresholds, [key]: Math.min(1, Math.max(0.1, Number(event.target.value) / 100)) } }))}
          />
          <span className="pve-muted">%</span>
        </span>
      )}
    </Field>
  );
  return (
    <form
      className="pve-form"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate(value);
      }}
    >
      <div className="pve-form__row pve-form__row--3">
        {percent("cpu", "CPU", "A node above this for the time below raises an alert")}
        {percent("mem", "Memory", "Used memory on a node")}
        {percent("storage", "Storage", "Any storage, pool or root disk")}
      </div>
      <div className="pve-form__row pve-form__row--3">
        <Field label="For at least" hint="Short spikes stay quiet">
          {(id) => (
            <span className="pve-unit">
              <Input
                id={id}
                type="number"
                min={0}
                max={120}
                mono
                value={String(Math.round(value.thresholds.sustain_s / 60))}
                onChange={(event) => set((old) => ({ ...old, thresholds: { ...old.thresholds, sustain_s: Math.max(0, Number(event.target.value)) * 60 } }))}
              />
              <span className="pve-muted">min</span>
            </span>
          )}
        </Field>
        <Field label="Check every" hint="How often each host is asked" error={fields.poll_s}>
          {(id) => (
            <span className="pve-unit">
              <Input id={id} type="number" min={2} max={300} mono value={String(value.poll_s)} onChange={(event) => set((old) => ({ ...old, poll_s: Math.max(2, Number(event.target.value)) }))} />
              <span className="pve-muted">s</span>
            </span>
          )}
        </Field>
        <div className="ui-field">
          <span className="ui-field__label" id="pve-notify-label">
            Notify admins
          </span>
          <span className="pve-inline">
            <Switch checked={value.notify} onChange={(checked) => set((old) => ({ ...old, notify: checked }))} label="Notify admins when an alert opens or clears" />
            <span className="pve-muted">{value.notify ? "When an alert opens or clears" : "Off"}</span>
          </span>
        </div>
      </div>
      {save.error && !Object.keys(fields).length ? <LoadError text={errorText(save.error)} /> : null}
      <div className="pve-form__actions">
        <Button type="submit" variant="primary" busy={save.isPending} disabled={!draft}>
          Save
        </Button>
        {draft ? <Button onClick={() => setDraft(null)}>Discard</Button> : null}
      </div>
    </form>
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
