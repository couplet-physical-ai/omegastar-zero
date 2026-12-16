import type { Certificate, DomainCheck, DomainState, DomainStatus, ServiceHost } from "../api/server";
import { MEETINGS } from "../api/server";
import type { Tone } from "../ui/feedback";

export interface Line {
  tone: Tone;
  label: string;
  detail: string;
}

const list = (values: string[]): string => values.join(", ");

/** The domain's status as a dot and a word, with a sentence about what happens next. */
export function domainStatusLine(state: Pick<DomainState, "domain" | "status" | "error">): Line {
  const statuses: Record<DomainStatus, Line> = {
    none: { tone: "neutral", label: "No domain", detail: "People reach the server by its address and the server uses its own certificate." },
    checking: { tone: "info", label: "Checking DNS", detail: `Looking up ${state.domain ?? "the domain"} and testing port 443.` },
    issuing: { tone: "info", label: "Getting a certificate", detail: "Let's Encrypt is checking the domain. This usually takes under a minute." },
    active: { tone: "ok", label: "Active", detail: `The server answers at https://${state.domain ?? ""} with a public certificate.` },
    error: {
      tone: "error",
      label: "Needs attention",
      detail: state.error?.message ?? "The certificate could not be issued. Check the domain again for next steps.",
    },
  };
  return statuses[state.status];
}

/** True while the server is still working on the domain and the page should look again. */
export const settling = (status: DomainStatus): boolean => status === "checking" || status === "issuing";

/** The Meetings switch: whether it is on, whether it can change now, and the sentence under it. */
export interface MeetingsSwitch {
  label: string;
  on: boolean;
  disabled: boolean;
  detail: string;
}

/**
 * Meetings as a switch, or null when this server has no Meetings.
 * Without a domain the switch is off and disabled. Setting a domain turns Meetings on unless someone turned it off.
 */
export function meetingsSwitch(state: Pick<DomainState, "domain" | "services" | "apply">): MeetingsSwitch | null {
  const meet = state.services.find((service) => service.id === MEETINGS);
  if (!meet) return null;
  if (!state.domain) {
    return { label: meet.label, on: false, disabled: true, detail: `${meet.label} needs a domain. It turns on when you add one.` };
  }
  const where = `meet.${state.domain}`;
  return {
    label: meet.label,
    on: meet.enabled,
    disabled: state.apply.status === "running",
    detail: meet.enabled ? `Video meetings at ${where}.` : `Off. Turn it on for video meetings at ${where}.`,
  };
}

/** Each preflight result as a line: DNS, port 443, every extra host name, then the verdict. */
export function preflightLines(check: DomainCheck): Line[] {
  const expected = check.expected_ips.length ? list(check.expected_ips) : "this server";
  const dns: Line = check.matches
    ? { tone: "ok", label: "DNS points here", detail: `${check.domain} resolves to ${list(check.resolves_to) || expected}.` }
    : check.resolves_to.length === 0
      ? { tone: "error", label: "Not in DNS yet", detail: `No A or AAAA record for ${check.domain} was found. Add one that points to ${expected}.` }
      : {
          tone: "error",
          label: "DNS points elsewhere",
          detail: `${check.domain} resolves to ${list(check.resolves_to)}, but this server is ${expected}.`,
        };
  const port: Line =
    check.port_443 === "open"
      ? { tone: "ok", label: "Port 443 is open", detail: "Let's Encrypt can reach the server to check the domain." }
      : check.port_443 === "closed"
        ? { tone: "error", label: "Port 443 is closed", detail: "Open TCP port 443 to the server in the firewall or router." }
        : { tone: "neutral", label: "Port 443 not tested", detail: "The server could not test it from outside; it may still work." };
  const names: Line[] = check.names.map((name) =>
    name.matches
      ? { tone: "ok", label: name.name, detail: `Resolves to ${list(name.resolves_to)}.` }
      : name.resolves_to.length === 0
        ? { tone: "warn", label: name.name, detail: `Not found. Add a record for it or a wildcard *.${check.domain}.` }
        : { tone: "warn", label: name.name, detail: `Resolves to ${list(name.resolves_to)}, not this server.` },
  );
  return [dns, port, ...names];
}

export type Verdict = { tone: Tone; label: string };

export function preflightVerdict(check: DomainCheck): Verdict {
  return check.ready
    ? { tone: "ok", label: "Ready. The server can get a certificate for this name." }
    : { tone: "warn", label: "Not ready yet. Fix the items below, then check again." };
}

const SOURCE_LABEL: Record<Certificate["source"], string> = {
  self_signed: "The server's own certificate",
  acme: "Let's Encrypt",
  custom: "Your own certificate",
};

export function certificateLine(certificate: Certificate | null): Line {
  if (!certificate) return { tone: "neutral", label: "Unknown", detail: "The server did not report its certificate." };
  const tone: Tone = certificate.source === "self_signed" ? "neutral" : "ok";
  const detail =
    certificate.source === "self_signed"
      ? "Apps pin its fingerprint; browsers show a warning."
      : certificate.source === "acme"
        ? "Renewed automatically before it expires."
        : "Uploaded by an admin. Replace it before it expires.";
  return { tone, label: SOURCE_LABEL[certificate.source], detail };
}

/** Whole days until `notAfter`, or null when unknown. */
export function daysLeft(notAfter: string | null, now = Date.now()): number | null {
  if (!notAfter) return null;
  const at = Date.parse(notAfter);
  return Number.isNaN(at) ? null : Math.floor((at - now) / 86_400_000);
}

export function expiryTone(days: number | null): Tone {
  if (days === null) return "neutral";
  if (days < 0) return "error";
  return days < 14 ? "warn" : "ok";
}

/** A service's own host name or port, as a status. */
export function hostLine(host: ServiceHost): Line {
  const where = host.url ?? (host.port ? `port ${host.port}` : host.prefix ?? "");
  const status = host.status.toLowerCase();
  if (status === "active" || status === "up" || status === "ok") return { tone: "ok", label: "Active", detail: where };
  if (status === "issuing" || status === "pending" || status === "checking") return { tone: "info", label: "Getting a certificate", detail: where };
  if (status === "error" || status === "failed") return { tone: "error", label: "Needs attention", detail: where };
  if (status === "port") return { tone: "neutral", label: "On its own port", detail: where };
  return { tone: "neutral", label: host.status, detail: where };
}

/** What the redirect URI will be once Google is configured; the server's own value wins. */
export function googleRedirect(state: Pick<DomainState, "domain" | "google">): string | null {
  return state.google.redirect_uri ?? (state.domain ? `https://${state.domain}/kc/realms/omz/broker/google/endpoint` : null);
}

export const looksLikeCertificate = (pem: string): boolean => /-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----/.test(pem);
export const looksLikeKey = (pem: string): boolean => /-----BEGIN (?:RSA |EC )?PRIVATE KEY-----[\s\S]+-----END (?:RSA |EC )?PRIVATE KEY-----/.test(pem);
