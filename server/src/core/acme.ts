//! The certificate authority the server asks for domain certificates: Let's Encrypt unless `[acme]` names another.

import { z } from "zod";

import { camel, decodeToml, struct } from "./toml.ts";

/// Let's Encrypt's production directory.
export const LETS_ENCRYPT = "https://acme-v02.api.letsencrypt.org/directory";

/// `[acme]` in `server.toml`, for a private or test certificate authority such as pebble.
export class Acme {
  /// Directory URL of the certificate authority; unset means Let's Encrypt.
  directory?: string;
  /// PEM file with the root certificate of the authority's own HTTPS endpoint; unset means the public roots.
  caRoot?: string;
  /// Email the authority may write to about expiring certificates.
  contact?: string;

  /// The directory URL to use.
  directoryUrl(): string {
    return this.directory ?? LETS_ENCRYPT;
  }

  /// Applies `OMZ_ACME_DIRECTORY`, `OMZ_ACME_CA_ROOT` and `OMZ_ACME_CONTACT`.
  applyEnv(env: (name: string) => string | undefined): void {
    const directory = env("OMZ_ACME_DIRECTORY");
    if (directory !== undefined) this.directory = directory;
    const root = env("OMZ_ACME_CA_ROOT");
    if (root !== undefined) this.caRoot = root;
    const contact = env("OMZ_ACME_CONTACT");
    if (contact !== undefined) this.contact = contact;
  }

  /// Reads `[acme]` from TOML text (as `toml::from_str::<Acme>`) or an already parsed table. Throws on unknown
  /// keys and wrong types.
  static fromToml(value: unknown): Acme {
    return typeof value === "string" ? decodeToml(value, ACME_TOML) : ACME_TOML.parse(value);
  }

  clone(): Acme {
    const copy = new Acme();
    copy.directory = this.directory;
    copy.caRoot = this.caRoot;
    copy.contact = this.contact;
    return copy;
  }
}

/// `Acme`'s `Deserialize`: `#[serde(default, deny_unknown_fields)]`.
export const ACME_TOML = struct(
  { directory: z.string().optional(), ca_root: z.string().optional(), contact: z.string().optional() },
  true,
).transform((t) => Object.assign(new Acme(), camel(t)));
