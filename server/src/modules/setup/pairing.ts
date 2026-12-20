//! The pairing code of `contract/pairing.md`, and the root-only file the server keeps it in.

import { join } from "node:path";

import { z } from "zod";

import {
  Base64Error,
  decodeBase64UrlNoPad,
  deserializeJson,
  serde,
  SerdeError,
  string,
  u16,
  u8,
} from "../../core/index.ts";
import { SetupError } from "./error.ts";
import { readText, writePrivate } from "./files.ts";

const PREFIX = "OMZ1-";
/// `crate::PAIRING_FILE` (index.ts exports it too; kept here so this file does not import the module root).
const PAIRING_FILE = "pairing.txt";

/// What a client needs to reach the server during setup and trust its certificate.
export interface PairingCode {
  v: number;
  /// Addresses, public first.
  h: string[];
  p: number;
  /// The setup token.
  t: string;
  /// SHA-256 of the leaf certificate's DER, lowercase hex.
  f: string;
}

export type PairingErrorVariant =
  | { kind: "Prefix" }
  | { kind: "Base64"; source: Base64Error }
  | { kind: "Json"; source: SerdeError }
  | { kind: "Version"; version: number };

function display(variant: PairingErrorVariant): string {
  switch (variant.kind) {
    case "Prefix":
      return `a pairing code starts with ${PREFIX}`;
    case "Base64":
      return "the pairing code is not valid base64url";
    case "Json":
      return "the pairing code does not hold the expected fields";
    case "Version":
      return `unsupported pairing code version ${variant.version}`;
  }
}

export class PairingError extends Error {
  readonly variant: PairingErrorVariant;

  constructor(variant: PairingErrorVariant) {
    super(display(variant));
    this.name = "PairingError";
    this.variant = variant;
  }

  get kind(): PairingErrorVariant["kind"] {
    return this.variant.kind;
  }

  /// The message, then each source's message after `: `.
  chain(): string {
    switch (this.variant.kind) {
      case "Base64":
      case "Json":
        return `${this.message}: ${this.variant.source.message}`;
      case "Prefix":
      case "Version":
        return this.message;
    }
  }
}

/// `PairingCode`'s `Deserialize`.
const PairingCodeSchema = serde(
  z.object({ v: u8(), h: z.array(string()), p: u16(), t: string(), f: string() }),
  { name: "PairingCode" },
);

/// `PairingCode` methods (`impl PairingCode`).
export const PairingCode = {
  encode(code: PairingCode): string {
    const json = JSON.stringify({ v: code.v, h: code.h, p: code.p, t: code.t, f: code.f });
    return `${PREFIX}${Buffer.from(json, "utf8").toString("base64url")}`;
  },

  decode(text: string): PairingCode {
    const trimmed = text.trim();
    if (!trimmed.startsWith(PREFIX)) {
      throw new PairingError({ kind: "Prefix" });
    }
    let bytes: Uint8Array;
    try {
      bytes = decodeBase64UrlNoPad(trimmed.slice(PREFIX.length));
    } catch (error) {
      if (error instanceof Base64Error) throw new PairingError({ kind: "Base64", source: error });
      throw error;
    }
    let code: PairingCode;
    try {
      // `serde_json::from_slice`.
      code = deserializeJson(bytes, PairingCodeSchema, { paths: false });
    } catch (error) {
      if (error instanceof SerdeError) throw new PairingError({ kind: "Json", source: error });
      throw error;
    }
    if (code.v === 1) return code;
    throw new PairingError({ kind: "Version", version: code.v });
  },

  /// The browser install page, with the token in the fragment so it never reaches a log.
  installUrl(code: PairingCode): string {
    return `${PairingCode.origin(code)}/install#t=${code.t}`;
  },

  /// Where the server answers, at its first address: `https://<host>:<port>`, an IPv6 host in brackets.
  origin(code: PairingCode): string {
    const host = code.h[0] ?? "127.0.0.1";
    return `https://${host.includes(":") ? `[${host}]` : host}:${code.p}`;
  },
};

export function path(dataDir: string): string {
  return join(dataDir, PAIRING_FILE);
}

export function save(dataDir: string, code: PairingCode): void {
  writePrivate(path(dataDir), `${PairingCode.encode(code)}\n`);
}

/// Reads the code the running server wrote into `dataDir`.
export function load(dataDir: string): PairingCode {
  const file = path(dataDir);
  const text = readText(file);
  try {
    return PairingCode.decode(text);
  } catch (error) {
    if (error instanceof PairingError) {
      throw new SetupError({ kind: "Invalid", code: "invalid_pairing_code", message: `${file}: ${error.message}` });
    }
    throw error;
  }
}
