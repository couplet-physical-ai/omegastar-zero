import type { ReactNode } from "react";

import { api } from "../api/client";
import { useLoad } from "../shell/useLoad";
import { Spinner, StatusDot } from "../ui";

interface Health {
  version: string;
  mode: string;
  services?: Record<string, string>;
}

interface Providers {
  password: boolean;
  google: boolean;
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="settings__row">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** Whether `url` names a domain rather than an IP address. */
export function hasDomain(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return !/^[\d.]+$/.test(host) && !host.includes(":") && host !== "localhost";
  } catch {
    return false;
  }
}

export function Server() {
  const health = useLoad(() => api.get<Health>("/healthz"), "health");
  const providers = useLoad(() => api.get<Providers>("/api/auth/providers"), "providers");
  const url = new URL(api.url("/"), window.location.href).origin;
  const domain = hasDomain(url);
  if (health.loading || providers.loading) return <Spinner />;
  return (
    <dl className="settings__facts">
      <Row label="Address">
        <code>{url}</code>
      </Row>
      <Row label="Domain">
        {domain ? (
          <StatusDot tone="ok" label="Set, with a public certificate" />
        ) : (
          <StatusDot tone="neutral" label="Not set; the server uses its own certificate" />
        )}
      </Row>
      <Row label="Google sign-in">
        {providers.data?.google ? (
          <StatusDot tone="ok" label="On" />
        ) : (
          <StatusDot tone="neutral" label={domain ? "Off" : "Off (needs a domain)"} />
        )}
      </Row>
      <Row label="Password sign-in">
        <StatusDot tone={providers.data?.password === false ? "neutral" : "ok"} label={providers.data?.password === false ? "Off" : "On"} />
      </Row>
      <Row label="Version">{health.data?.version ?? "unknown"}</Row>
      <Row label="Mode">{health.data?.mode ?? "unknown"}</Row>
      {Object.entries(health.data?.services ?? {}).map(([name, state]) => (
        <Row key={name} label={name.charAt(0).toUpperCase() + name.slice(1)}>
          <StatusDot tone={state === "up" ? "ok" : "neutral"} label={state === "up" ? "Up" : "Starting"} />
        </Row>
      ))}
    </dl>
  );
}
