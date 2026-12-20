import { api } from "./client";

export type DomainStatus = "none" | "checking" | "issuing" | "active" | "error";
export type CertificateSource = "self_signed" | "acme" | "custom";

export interface Certificate {
  source: CertificateSource;
  names: string[];
  issuer: string;
  not_after: string | null;
}

/** One service that lives on its own host name (`chat.<domain>`) or, without a domain, on its own port. */
export interface ServiceHost {
  service: string;
  prefix: string | null;
  /** Plain-HTTP `host:port` the server proxies the host to. */
  upstream: string | null;
  url: string | null;
  port: number | null;
  status: string;
}

/** A core service that needs the domain, such as Meetings (`meet`). */
export interface DomainService {
  id: string;
  label: string;
  enabled: boolean;
}

export type ApplyStatus = "idle" | "running" | "done" | "failed";

/** The id of Meetings among the domain services. */
export const MEETINGS = "meet";

/** `GET /api/v1/server/domain` (admin). */
export interface DomainState {
  domain: string | null;
  status: DomainStatus;
  certificate: Certificate | null;
  public_ip: string | null;
  error: { code: string; message: string } | null;
  google: { enabled: boolean; redirect_uri: string | null };
  hostnames: ServiceHost[];
  services: DomainService[];
  /** The background job that moves the services after a change. */
  apply: { status: ApplyStatus; detail: string };
}

/** One extra name the preflight looked at, such as `chat.<domain>`. */
export interface NameCheck {
  name: string;
  resolves_to: string[];
  matches: boolean;
}

/** `POST /api/v1/server/domain/check`. */
export interface DomainCheck {
  domain: string;
  expected_ips: string[];
  resolves_to: string[];
  matches: boolean;
  port_443: "open" | "closed" | "unknown";
  ready: boolean;
  advice: string[];
  names: NameCheck[];
}

type Raw = Record<string, unknown>;

const record = (value: unknown): Raw => (value && typeof value === "object" ? (value as Raw) : {});
const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null);
const texts = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);

const STATUSES: readonly DomainStatus[] = ["none", "checking", "issuing", "active", "error"];
const SOURCES: readonly CertificateSource[] = ["self_signed", "acme", "custom"];
const APPLY: readonly ApplyStatus[] = ["idle", "running", "done", "failed"];

function asService(value: unknown): DomainService[] {
  const raw = record(value);
  const id = text(raw.id);
  return id ? [{ id, label: text(raw.label) ?? id, enabled: raw.enabled === true }] : [];
}

function asCertificate(value: unknown): Certificate | null {
  if (!value || typeof value !== "object") return null;
  const raw = record(value);
  const source = SOURCES.find((entry) => entry === raw.source) ?? "self_signed";
  return { source, names: texts(raw.names), issuer: text(raw.issuer) ?? "", not_after: text(raw.not_after) };
}

function asHost(value: unknown): ServiceHost[] {
  const raw = record(value);
  const service = text(raw.service) ?? text(raw.name);
  if (!service) return [];
  return [
    {
      service,
      prefix: text(raw.prefix),
      upstream: text(raw.upstream),
      url: text(raw.url),
      port: typeof raw.port === "number" ? raw.port : null,
      status: hostStatus(raw),
    },
  ];
}

/**
 * A service address's state. The server sends no `status` on an address.
 * With a domain, the state is the address's own certificate state (issuing, active or error).
 * Without a domain, `certificate` is null and the service answers on its own port.
 */
function hostStatus(raw: Record<string, unknown>): string {
  const own = text(raw.status);
  if (own) return own;
  if (raw.certificate === null) return "port";
  return text(record(raw.certificate).status) ?? "unknown";
}

/** Reads the domain answer; fields a server leaves out fall back to "nothing set". */
export function asDomainState(data: unknown): DomainState {
  const raw = record(data);
  const domain = text(raw.domain);
  const status = STATUSES.find((entry) => entry === raw.status) ?? (domain ? "checking" : "none");
  const error = raw.error && typeof raw.error === "object" ? record(raw.error) : null;
  const google = record(raw.google);
  const apply = record(raw.apply);
  return {
    domain,
    status,
    certificate: asCertificate(raw.certificate),
    public_ip: text(raw.public_ip),
    error: error ? { code: text(error.code) ?? "error", message: text(error.message) ?? "Something went wrong." } : null,
    google: { enabled: google.enabled === true, redirect_uri: text(google.redirect_uri) },
    hostnames: Array.isArray(raw.hostnames) ? raw.hostnames.flatMap(asHost) : [],
    services: Array.isArray(raw.services) ? raw.services.flatMap(asService) : [],
    apply: { status: APPLY.find((entry) => entry === apply.status) ?? "idle", detail: text(apply.detail) ?? "" },
  };
}

export function asDomainCheck(data: unknown): DomainCheck {
  const raw = record(data);
  const port = raw.port_443 === "open" || raw.port_443 === "closed" ? raw.port_443 : "unknown";
  const names = Array.isArray(raw.names)
    ? raw.names.flatMap((item: unknown) => {
        const entry = record(item);
        const name = text(entry.name);
        return name ? [{ name, resolves_to: texts(entry.resolves_to), matches: entry.matches === true }] : [];
      })
    : [];
  return {
    domain: text(raw.domain) ?? "",
    expected_ips: texts(raw.expected_ips),
    resolves_to: texts(raw.resolves_to),
    matches: raw.matches === true,
    port_443: port,
    ready: raw.ready === true,
    advice: texts(raw.advice),
    names,
  };
}

const DOMAIN = "/api/v1/server/domain";

export const loadDomain = (): Promise<DomainState> => api.get<unknown>(DOMAIN).then(asDomainState);
export const checkDomain = (domain: string): Promise<DomainCheck> => api.post<unknown>(`${DOMAIN}/check`, { domain }).then(asDomainCheck);
export const setDomain = (domain: string, skipChecks = false): Promise<DomainState> =>
  api.put<unknown>(DOMAIN, skipChecks ? { domain, skip_checks: true } : { domain }).then(asDomainState);
export const removeDomain = (): Promise<unknown> => api.del(DOMAIN);
/**
 * Turns Meetings on or off for the current domain, with `meetings` in `server.domain.set`.
 * Turning it off skips the preflight, which only matters for what turns on.
 */
export const setMeetings = (domain: string, on: boolean): Promise<DomainState> =>
  api.put<unknown>(DOMAIN, on ? { domain, meetings: true } : { domain, meetings: false, skip_checks: true }).then(asDomainState);

export const setCertificate = (certPem: string, keyPem: string): Promise<unknown> =>
  api.put("/api/v1/server/certificate", { cert_pem: certPem, key_pem: keyPem });
export const removeCertificate = (): Promise<unknown> => api.del("/api/v1/server/certificate");

export const setGoogle = (clientId: string, clientSecret: string): Promise<unknown> =>
  api.put("/api/v1/server/sso/google", { client_id: clientId, client_secret: clientSecret });
export const removeGoogle = (): Promise<unknown> => api.del("/api/v1/server/sso/google");

export interface HostnameInput {
  prefix: string;
  upstream: string;
  port?: number;
}

const hostnamePath = (service: string) => `/api/v1/server/hostnames/${encodeURIComponent(service)}`;
/** `server.hostnames.set`: gives a service its own host, or changes it. */
export const setHostname = (service: string, input: HostnameInput): Promise<unknown> => api.put(hostnamePath(service), input);
/** `server.hostnames.remove`: the service stops being served at its own host and port. */
export const removeHostname = (service: string): Promise<unknown> => api.del(hostnamePath(service));

/** Lowercases and strips a scheme, path or trailing dot someone pasted along with the name. */
export function normalizeDomain(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "")
    .replace(/[/?#].*$/, "")
    .replace(/:\d+$/, "")
    .replace(/\.$/, "");
}

/** Whether `name` looks like a domain we can ask a certificate for (no IP addresses, at least one dot). */
export function isDomainName(name: string): boolean {
  if (name.length > 253 || /^[\d.]+$/.test(name)) return false;
  const labels = name.split(".");
  if (labels.length < 2) return false;
  return labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) && /[a-z]/.test(labels[labels.length - 1] ?? "");
}
