/** A decoded pairing code (contract/pairing.md). */
export interface Pairing {
  hosts: string[];
  port: number;
  token: string;
  fingerprint: string;
}

export class PairingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PairingError";
  }
}

const PREFIX = "OMZ1-";

function base64UrlDecode(text: string): string {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new PairingError("The code has characters a pairing code never contains.");
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  const binary = atob(padded);
  return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
}

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string" && item.length > 0);

/** Whitespace and box-drawing frame lines a terminal selection may carry along with a wrapped code. */
const WRAPPING = /[\s\u2500-\u257f]+/g;

/** Parses `OMZ1-<base64url JSON>`, ignoring whitespace and frame lines a terminal may have wrapped into it. */
export function decodePairingCode(input: string): Pairing {
  const code = input.replace(WRAPPING, "");
  if (!code.startsWith(PREFIX)) throw new PairingError("A pairing code starts with OMZ1-.");
  let data: unknown;
  try {
    data = JSON.parse(base64UrlDecode(code.slice(PREFIX.length)));
  } catch (error) {
    if (error instanceof PairingError) throw error;
    throw new PairingError("The code is cut short or mistyped. Copy it again from the server.");
  }
  const fields = (data ?? {}) as Record<string, unknown>;
  if (fields.v !== 1) throw new PairingError("This pairing code comes from a newer server version.");
  const { h, p, t, f } = fields;
  if (!isStringArray(h) || h.length === 0) throw new PairingError("The code lists no server address.");
  if (typeof p !== "number" || !Number.isInteger(p) || p < 1 || p > 65535) throw new PairingError("The code has no valid port.");
  if (typeof t !== "string" || !t) throw new PairingError("The code has no setup token.");
  if (typeof f !== "string" || !/^[0-9a-f]{64}$/.test(f)) throw new PairingError("The code has no valid certificate fingerprint.");
  return { hosts: h, port: p, token: t, fingerprint: f };
}

/** `https://host:port`, bracketing IPv6 addresses. */
export function serverUrl(host: string, port: number): string {
  return `https://${host.includes(":") ? `[${host}]` : host}:${port}`;
}

/** The setup token from a full pairing code, or the input itself when it is a bare token. */
export function setupTokenFrom(input: string): string {
  const text = input.replace(WRAPPING, "");
  return text.startsWith(PREFIX) ? decodePairingCode(text).token : text;
}
