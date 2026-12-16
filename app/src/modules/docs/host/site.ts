// The server's own web hosts, which links in a page are compared with.
// A URL on one of them is ours: a page link, whose title depends on who reads it.
// The current origin always counts.
// The app adds the configured domain once it knows it, and the domain can change while the app runs.

let configured: string[] = [];

/** The configured public hosts of the server (`docs.example.com`), lowercase, without port. */
export function setOwnHosts(hosts: readonly string[]) {
  configured = [...new Set(hosts.map((h) => h.trim().toLowerCase().replace(/:\d+$/, "")).filter(Boolean))];
}

/** The configured hosts plus the current page's host. */
export function ownHosts(): string[] {
  const here = typeof location !== "undefined" ? location.hostname.toLowerCase() : "";
  return here && !configured.includes(here) ? [...configured, here] : configured;
}

export const isOwnHost = (hostname: string): boolean => ownHosts().includes(hostname.toLowerCase());

/** The origin page URLs are written with: the first configured host over https, else the current origin. */
export function ownOrigin(): string {
  if (configured[0]) return `https://${configured[0]}`;
  return typeof location !== "undefined" ? location.origin : "";
}
