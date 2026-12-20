// The meeting service's own credentials, made once and kept in a 0600 file under `data_dir/meet`.

import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, statSync, writeSync } from "node:fs";

import { z } from "zod";

import { fromStr, serde } from "../../core/index.ts";
import { MeetError } from "./error.ts";

const FILE = "secrets.json";
const MASKED = "Secrets(***)";

/** The fields of {@link Secrets}, in the order they are saved. */
export interface SecretFields {
  /** Signs room tokens; Prosody checks them with it. */
  jwt: string;
  jicofo: string;
  jvb: string;
  /** The shared secret TURN credentials are made from. */
  turn: string;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function randomHex(bytes: number): string {
  try {
    return randomBytes(bytes).toString("hex");
  } catch (error) {
    throw MeetError.random(asError(error));
  }
}

/** `Path::join` with a relative name: adds a separator unless `base` is empty or ends in one. */
function join(base: string, name: string): string {
  if (base === "" || base.endsWith("/")) {
    return `${base}${name}`;
  }
  return `${base}/${name}`;
}

/** The directory meeting files live in. */
export function dir(dataDir: string): string {
  return join(dataDir, "meet");
}

/** `Path::exists`: whether the path's metadata can be read, following links. */
function exists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

/** The saved file (`#[derive(Deserialize)] struct Secrets`): the four fields as strings; other fields are ignored. */
const SecretsFile = serde(
  z.object({ jwt: z.string(), jicofo: z.string(), jvb: z.string(), turn: z.string() }),
  { name: "Secrets" },
);

/** `serde_json::from_str::<Secrets>`, with core's deserializer and its error text. */
function parse(text: string): SecretFields {
  return fromStr(SecretsFile, text);
}

/** Credentials only the daemon and the meeting containers know. Printing one shows `Secrets(***)`. */
export class Secrets implements SecretFields {
  jwt: string;
  jicofo: string;
  jvb: string;
  turn: string;

  constructor(fields: SecretFields) {
    this.jwt = fields.jwt;
    this.jicofo = fields.jicofo;
    this.jvb = fields.jvb;
    this.turn = fields.turn;
  }

  /** Reads the secrets under `dataDir`, making and saving them the first time. */
  static loadOrCreate(dataDir: string): Secrets {
    const folder = dir(dataDir);
    const path = join(folder, FILE);
    if (exists(path)) {
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
      } catch (error) {
        throw MeetError.file(path, asError(error));
      }
      try {
        return new Secrets(parse(text));
      } catch (error) {
        throw MeetError.json(path, asError(error));
      }
    }
    const secrets = new Secrets({
      jwt: randomHex(32),
      jicofo: randomHex(24),
      jvb: randomHex(24),
      turn: randomHex(24),
    });
    try {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw MeetError.file(folder, asError(error));
    }
    const json = Buffer.from(JSON.stringify(secrets.fields(), null, 2), "utf8");
    let fd: number;
    try {
      fd = openSync(path, "wx", 0o600);
    } catch (error) {
      throw MeetError.file(path, asError(error));
    }
    try {
      let written = 0;
      while (written < json.length) {
        written += writeSync(fd, json, written, json.length - written);
      }
    } catch (error) {
      throw MeetError.file(path, asError(error));
    } finally {
      closeSync(fd);
    }
    return secrets;
  }

  /** The fields as serde serializes them. */
  fields(): SecretFields {
    return { jwt: this.jwt, jicofo: this.jicofo, jvb: this.jvb, turn: this.turn };
  }

  /** Whether `other` holds the same four values. */
  equals(other: SecretFields): boolean {
    return (
      this.jwt === other.jwt &&
      this.jicofo === other.jicofo &&
      this.jvb === other.jvb &&
      this.turn === other.turn
    );
  }

  toString(): string {
    return MASKED;
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return MASKED;
  }
}
