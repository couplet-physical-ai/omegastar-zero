import { type ReactNode, useEffect, useState } from "react";

import { loadProviders } from "../api/auth";
import { api } from "../api/client";
import { type DomainState, loadDomain, type ServiceHost, setMeetings } from "../api/server";
import { errorText } from "../setup/screens";
import { useLoad } from "../shell/useLoad";
import { Button, CopyField, EmptyState, GroupHeader, Icon, List, ListItem, Spinner, StatusDot, Switch } from "../ui";
import {
  certificateLine,
  daysLeft,
  domainStatusLine,
  expiryTone,
  googleRedirect,
  hostLine,
  meetingsSwitch,
  settling,
} from "./domain";
import { DomainDialog, RemoveDomainDialog } from "./DomainDialogs";
import { DomainSwitch } from "./DomainSwitch";
import { formatDate } from "./format";
import { GoogleLock } from "./GoogleLock";
import { CertificateDialog, GoogleDialog, HostnameDialog, RemoveCertificateDialog, RemoveGoogleDialog, RemoveHostnameDialog } from "./ServerDialogs";
import { ServerUpdates } from "./ServerUpdates";
import "./server.css";

interface Health {
  version: string;
  mode: string;
  services?: Record<string, string>;
}

/** How often the page looks again while the server checks DNS or gets a certificate. */
const SETTLE_MS = 3000;
/** Expiry closer than this shows how many days are left. */
const SOON_DAYS = 30;

type Open = "domain" | "remove-domain" | "certificate" | "remove-certificate" | "google" | "remove-google" | null;

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="settings__row">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

const capitalize = (value: string): string => value.charAt(0).toUpperCase() + value.slice(1);

/** A service id as people say it: short ids such as `erp` are acronyms. */
const serviceName = (id: string): string => (id.length <= 3 ? id.toUpperCase() : capitalize(id));

/** Version, mode, sign-in methods and bundled services: what the server reports to everyone. */
function StatusFacts() {
  const health = useLoad(() => api.get<Health>("/healthz"), "health");
  const providers = useLoad(loadProviders, "providers");
  const url = new URL(api.url("/"), window.location.href).origin;
  if (health.loading && providers.loading) return <Spinner />;
  return (
    <section className="settings__group" aria-labelledby="server-status-title">
      <GroupHeader label={<span id="server-status-title">Status</span>} />
      <dl className="server__facts">
        <Row label="Address">
          <code>{url}</code>
        </Row>
        <Row label="Password sign-in">
          <StatusDot tone={providers.data?.password === false ? "neutral" : "ok"} label={providers.data?.password === false ? "Off" : "On"} />
        </Row>
        <Row label="Passkeys">
          <StatusDot tone={providers.data?.passkey ? "ok" : "neutral"} label={providers.data?.passkey ? "On" : "Off (needs a domain)"} />
        </Row>
        <Row label="Version">
          <span className="server__mono">{health.data?.version ?? "unknown"}</span>
        </Row>
        <Row label="Mode">{health.data?.mode ?? "unknown"}</Row>
        {Object.entries(health.data?.services ?? {}).map(([name, state]) => (
          <Row key={name} label={capitalize(name)}>
            <StatusDot tone={state === "up" ? "ok" : "neutral"} label={state === "up" ? "Up" : "Starting"} />
          </Row>
        ))}
      </dl>
    </section>
  );
}

function DomainGroup({ state, onOpen }: { state: DomainState; onOpen: (open: Open) => void }) {
  const line = domainStatusLine(state);
  const action =
    state.status === "none" ? (
      <Button size="sm" variant="primary" icon="plus" onClick={() => onOpen("domain")}>
        Add a domain
      </Button>
    ) : (
      <span className="server__actions">
        <Button size="sm" variant="ghost" onClick={() => onOpen("remove-domain")}>
          Remove
        </Button>
        <Button size="sm" onClick={() => onOpen("domain")}>
          {state.status === "error" ? "Check again" : "Change"}
        </Button>
      </span>
    );
  return (
    <section className="settings__group" aria-labelledby="server-domain-title">
      <GroupHeader label={<span id="server-domain-title">Domain</span>} action={action} />
      <List label="Domain">
        <ListItem
          leading={
            <span className="settings__module-icon" aria-hidden="true">
              <Icon name="globe" size={15} />
            </span>
          }
          title={state.domain ? <span className="server__mono">{state.domain}</span> : "No domain"}
          meta={line.detail}
          trailing={
            state.status === "none" ? null : (
              <span className="server__status">
                {settling(state.status) ? (
                  <>
                    <Spinner size={12} label={line.label} />
                    <span className="server__settling" aria-hidden="true">
                      {line.label}
                    </span>
                  </>
                ) : (
                  <StatusDot tone={line.tone} label={line.label} />
                )}
              </span>
            )
          }
        />
      </List>
    </section>
  );
}

function CertificateGroup({ state, onOpen }: { state: DomainState; onOpen: (open: Open) => void }) {
  const certificate = state.certificate;
  const line = certificateLine(certificate);
  const days = daysLeft(certificate?.not_after ?? null);
  const custom = certificate?.source === "custom";
  return (
    <section className="settings__group" aria-labelledby="server-certificate-title">
      <GroupHeader
        label={<span id="server-certificate-title">Certificate</span>}
        action={
          <span className="server__actions">
            {custom ? (
              <Button size="sm" variant="ghost" onClick={() => onOpen("remove-certificate")}>
                Remove
              </Button>
            ) : null}
            <Button size="sm" icon="lock" onClick={() => onOpen("certificate")}>
              {custom ? "Replace" : "Use your own"}
            </Button>
          </span>
        }
      />
      <dl className="server__facts">
        <Row label="Source">
          <span className="server__fact">
            <StatusDot tone={line.tone} label={line.label} />
            <span className="muted">{line.detail}</span>
          </span>
        </Row>
        {certificate?.names.length ? (
          <Row label="Names">
            <span className="server__mono">{certificate.names.join(", ")}</span>
          </Row>
        ) : null}
        {certificate?.issuer ? <Row label="Issuer">{certificate.issuer}</Row> : null}
        {certificate?.not_after ? (
          <Row label="Expires">
            <span className="server__fact">
              <span className="server__mono">{formatDate(certificate.not_after)}</span>
              {days !== null && days < SOON_DAYS ? (
                <StatusDot tone={expiryTone(days)} label={days < 0 ? "Expired" : `in ${days} ${days === 1 ? "day" : "days"}`} />
              ) : null}
            </span>
          </Row>
        ) : null}
      </dl>
    </section>
  );
}

function GoogleGroup({ state, onOpen }: { state: DomainState; onOpen: (open: Open) => void }) {
  const active = state.status === "active";
  const redirect = googleRedirect(state);
  const on = state.google.enabled;
  const action = on ? (
    <span className="server__actions">
      <Button size="sm" variant="ghost" onClick={() => onOpen("remove-google")}>
        Turn off
      </Button>
      <Button size="sm" onClick={() => onOpen("google")}>
        Replace credentials
      </Button>
    </span>
  ) : active ? (
    <Button size="sm" onClick={() => onOpen("google")}>
      Turn on
    </Button>
  ) : null;
  return (
    <section className="settings__group" aria-labelledby="server-google-title">
      <GroupHeader label={<span id="server-google-title">Google sign-in</span>} action={action} />
      <List label="Google sign-in">
        <ListItem
          leading={
            <span className="settings__module-icon" aria-hidden="true">
              <Icon name="user" size={15} />
            </span>
          }
          title="Sign in with Google"
          meta={
            on
              ? "People can sign in with their Google account."
              : active
                ? "Off. Turn it on with an OAuth client from the Google Cloud console."
                : "Google sign-in needs an active domain. Add one above first."
          }
          trailing={<StatusDot tone={on ? "ok" : "neutral"} label={on ? "On" : "Off"} />}
        />
      </List>
      {redirect && (on || active) ? (
        <div className="server__copy">
          <span className="server__copy-label">Authorized redirect URI</span>
          <CopyField text={redirect} label="Redirect URI" />
        </div>
      ) : null}
      <GoogleLock />
    </section>
  );
}

/** Meetings: on with the domain by default, off and disabled without one. */
function MeetingsGroup({ state, onChanged }: { state: DomainState; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const meetings = meetingsSwitch(state);
  if (!meetings) return null;
  const toggle = async (on: boolean) => {
    if (!state.domain) return;
    setBusy(true);
    setError("");
    try {
      await setMeetings(state.domain, on);
      onChanged();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };
  const moving = state.apply.status === "running";
  return (
    <section className="settings__group" aria-labelledby="server-meetings-title">
      <GroupHeader label={<span id="server-meetings-title">Services on the domain</span>} />
      <List label="Services on the domain">
        <ListItem
          leading={
            <span className="settings__module-icon" aria-hidden="true">
              <Icon name="globe" size={15} />
            </span>
          }
          title={meetings.label}
          meta={moving ? state.apply.detail || "Applying the change…" : meetings.detail}
          trailing={
            <span className="settings__toggle">
              {moving || busy ? <Spinner size={12} label="Applying" /> : <StatusDot tone={meetings.on ? "ok" : "neutral"} label={meetings.on ? "On" : "Off"} />}
              <Switch checked={meetings.on} label={meetings.label} disabled={meetings.disabled || busy} onChange={(on) => void toggle(on)} />
            </span>
          }
        />
      </List>
      {error ? (
        <p className="settings__group-empty" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}

function HostsGroup({ state, onChanged }: { state: DomainState; onChanged: () => void }) {
  const [open, setOpen] = useState<{ kind: "set"; host: ServiceHost | null } | { kind: "remove"; host: ServiceHost } | null>(null);
  const done = () => {
    setOpen(null);
    onChanged();
  };
  return (
    <section className="settings__group" aria-labelledby="server-hosts-title">
      <GroupHeader
        label={<span id="server-hosts-title">Service addresses</span>}
        count={state.hostnames.length}
        action={
          <Button size="sm" variant="ghost" icon="plus" onClick={() => setOpen({ kind: "set", host: null })}>
            Add
          </Button>
        }
      />
      {state.hostnames.length ? (
        <List label="Service addresses">
          {state.hostnames.map((host) => {
            const line = hostLine(host);
            return (
              <ListItem
                key={host.service}
                title={serviceName(host.service)}
                meta={<span className="server__mono">{line.detail}</span>}
                trailing={
                  <span className="server__host-actions">
                    {host.status === "port" ? null : <StatusDot tone={line.tone} label={line.label} />}
                    <Button size="sm" variant="ghost" aria-label={`Change ${host.service}`} onClick={() => setOpen({ kind: "set", host })}>
                      Change
                    </Button>
                    <Button size="sm" variant="ghost" aria-label={`Remove ${host.service}`} onClick={() => setOpen({ kind: "remove", host })}>
                      Remove
                    </Button>
                  </span>
                }
              />
            );
          })}
        </List>
      ) : (
        <p className="settings__group-empty">No service has an address of its own. Add one to serve a service, such as an ERP, at its own name.</p>
      )}
      {open?.kind === "set" ? <HostnameDialog host={open.host} domain={state.status === "active" ? state.domain : null} onClose={() => setOpen(null)} onSaved={done} /> : null}
      {open?.kind === "remove" ? <RemoveHostnameDialog host={open.host} onClose={() => setOpen(null)} onRemoved={done} /> : null}
      {!state.hostnames.length ? null : state.domain && state.status === "active" ? (
        <p className="settings__group-empty">
          Each service gets its own name under {state.domain}. A wildcard record for <code>*.{state.domain}</code> covers them all.
        </p>
      ) : (
        <p className="settings__group-empty">
          {state.domain ? "Until the domain is active" : "Without a domain"}, each of these services listens on its own port with the server's certificate.
        </p>
      )}
    </section>
  );
}

/** Servers older than the domain endpoint only report their status. */
function OlderServer() {
  return (
    <div className="settings__modules server">
      <p className="settings__note">This server cannot change its domain from the app yet. Update it to manage the domain, certificate and Google sign-in here.</p>
      <StatusFacts />
    </div>
  );
}

export function Server() {
  const domain = useLoad(loadDomain, "server-domain");
  const [open, setOpen] = useState<Open>(null);
  const status = domain.data?.status;
  const moving = domain.data?.apply.status === "running";
  const reload = domain.reload;
  useEffect(() => {
    if (!moving && (!status || !settling(status))) return undefined;
    const timer = setInterval(reload, SETTLE_MS);
    return () => clearInterval(timer);
  }, [status, moving, reload]);
  if (domain.loading && !domain.data) return <Spinner />;
  if (domain.error && !domain.data) {
    if (domain.error.status === 404 || domain.error.status === 405) return <OlderServer />;
    return <EmptyState title="Server settings did not load" body={errorText(domain.error)} action={<Button onClick={reload}>Try again</Button>} />;
  }
  const state = domain.data;
  if (!state) return null;
  const close = () => setOpen(null);
  const done = () => {
    setOpen(null);
    reload();
  };
  return (
    <div className="settings__modules server">
      <DomainSwitch domain={state.domain} active={state.status === "active"} />
      <DomainGroup state={state} onOpen={setOpen} />
      <CertificateGroup state={state} onOpen={setOpen} />
      <GoogleGroup state={state} onOpen={setOpen} />
      <MeetingsGroup state={state} onChanged={reload} />
      <HostsGroup state={state} onChanged={reload} />
      <ServerUpdates />
      <StatusFacts />
      {open === "domain" ? <DomainDialog state={state} onClose={close} onSaved={done} /> : null}
      {open === "remove-domain" && state.domain ? <RemoveDomainDialog domain={state.domain} onClose={close} onRemoved={done} /> : null}
      {open === "certificate" ? <CertificateDialog onClose={close} onSaved={done} /> : null}
      {open === "remove-certificate" ? <RemoveCertificateDialog hasDomain={state.status === "active"} onClose={close} onRemoved={done} /> : null}
      {open === "google" ? (
        <GoogleDialog redirect={googleRedirect(state) ?? ""} replacing={state.google.enabled} onClose={close} onSaved={done} />
      ) : null}
      {open === "remove-google" ? <RemoveGoogleDialog onClose={close} onRemoved={done} /> : null}
    </div>
  );
}
