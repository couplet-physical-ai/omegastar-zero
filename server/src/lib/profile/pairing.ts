// Pairing codes follow `contract/pairing.md`.
// Decoding requires base64url without padding or stray trailing bits (`URL_SAFE_NO_PAD`).
// JSON deserialization follows serde_json's derived-struct rules.

import { z } from "zod";

import { decodeBase64UrlNoPad } from "../../core/base64.ts";
import { deserializeJson, serde, u16, u32 } from "../../core/serde/index.ts";
import { ProfileError } from "./errors.ts";

/// Every version 1 pairing code starts with this.
export const PREFIX = "OMZ1-";

/// A decoded pairing code, as described in `contract/pairing.md`.
/// On the wire: `{"v":…,"h":[…],"p":…,"t":"…","f":"…"}`.
export class PairingCode {
  version: number;
  /// Server addresses, public ones first.
  hosts: string[];
  port: number;
  /// The setup token sent as `Authorization: Setup <token>`.
  token: string;
  /// SHA-256 of the server's leaf certificate DER, lowercase hex.
  fingerprint: string;

  constructor(init: { version: number; hosts: string[]; port: number; token: string; fingerprint: string }) {
    this.version = init.version;
    this.hosts = init.hosts;
    this.port = init.port;
    this.token = init.token;
    this.fingerprint = init.fingerprint;
  }

  /// `FromStr`: accepts surrounding whitespace, since codes are pasted.
  static parse(text: string): PairingCode {
    const trimmed = text.trim();
    if (!trimmed.startsWith(PREFIX)) {
      throw new ProfileError({ kind: "pairing_prefix" });
    }
    let bytes: Uint8Array;
    try {
      bytes = decodeBase64UrlNoPad(trimmed.slice(PREFIX.length));
    } catch (error) {
      throw new ProfileError({ kind: "pairing_base64", cause: error });
    }
    let code: PairingCode;
    try {
      code = fromJson(bytes);
    } catch (error) {
      throw new ProfileError({ kind: "pairing_json", cause: error });
    }
    if (code.version !== 1) {
      throw new ProfileError({ kind: "pairing_version", version: code.version });
    }
    if (code.hosts.length === 0) {
      throw new ProfileError({ kind: "pairing_no_hosts" });
    }
    return code;
  }

  /// The code as the server prints it.
  encode(): string {
    const json = JSON.stringify({ v: this.version, h: this.hosts, p: this.port, t: this.token, f: this.fingerprint });
    return `${PREFIX}${Buffer.from(json, "utf8").toString("base64url")}`;
  }

  /// `https://<host>:<port>` for every address, in order; IPv6 addresses get brackets.
  urls(): string[] {
    return this.hosts.map((host) => (host.includes(":") ? `https://[${host}]:${this.port}` : `https://${host}:${this.port}`));
  }
}

// The serde schema maps the wire field names and ignores unknown object keys.

/// The derived `Deserialize` of `PairingCode` (field renames `v h p t f`, unknown keys ignored).
const PairingCodeSchema = serde(
  z.object({ v: u32(), h: z.array(z.string()), p: u16(), t: z.string(), f: z.string() }),
  { name: "PairingCode" },
);

/// `serde_json::from_slice::<PairingCode>`; throws `SerdeError` with serde_json's text.
function fromJson(bytes: Uint8Array): PairingCode {
  const { v, h, p, t, f } = deserializeJson(bytes, PairingCodeSchema, { paths: false });
  return new PairingCode({ version: v, hosts: h, port: p, token: t, fingerprint: f });
}
