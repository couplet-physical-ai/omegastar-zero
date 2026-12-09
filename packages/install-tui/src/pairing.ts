/** The pairing code `OMZ1-<base64url JSON>` (contract/pairing.md). */
export interface Pairing {
  hosts: string[];
  port: number;
  token: string;
  fingerprint: string;
}

const PREFIX = "OMZ1-";

export function decodePairing(code: string): Pairing | null {
  const text = code.replace(/\s+/g, "");
  if (!text.startsWith(PREFIX)) return null;
  try {
    const json = Buffer.from(text.slice(PREFIX.length), "base64url").toString("utf8");
    const value = JSON.parse(json) as Record<string, unknown>;
    const hosts = Array.isArray(value.h) ? value.h.filter((host): host is string => typeof host === "string" && host !== "") : [];
    if (value.v !== 1 || typeof value.p !== "number" || typeof value.t !== "string" || typeof value.f !== "string") return null;
    return { hosts, port: value.p, token: value.t, fingerprint: value.f };
  } catch {
    return null;
  }
}

/** `https://host:port`, bracketing IPv6 addresses. */
export function serverUrl(host: string, port: number): string {
  return `https://${host.includes(":") ? `[${host}]` : host}:${port}`;
}

/** The browser install page; the token sits in the fragment so it never reaches a log. */
export function installUrl(pairing: Pairing): string {
  return `${serverUrl(pairing.hosts[0] ?? "127.0.0.1", pairing.port)}/install#t=${pairing.token}`;
}

/** Splits `text` into lines of at most `width` characters. */
export function chunk(text: string, width: number): string[] {
  const size = Math.max(1, Math.floor(width));
  const lines: string[] = [];
  for (let start = 0; start < text.length; start += size) lines.push(text.slice(start, start + size));
  return lines.length > 0 ? lines : [""];
}

/** The widest even split of `text` into at most `width` columns, so wrapped lines come out nearly equal. */
export function balancedChunk(text: string, width: number): string[] {
  const rows = Math.max(1, Math.ceil(text.length / Math.max(1, Math.floor(width))));
  return chunk(text, Math.ceil(text.length / rows));
}
