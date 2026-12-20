// Profile files follow `contract/profile.md`. Core uses smol-toml and zod schemas to parse them.
// The desktop app and older `omzero` builds read and write this format.
// Parse error text comes from smol-toml and zod.

import { closeSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";

import { z } from "zod";

import { camel, decodeToml, isTable, struct, TomlStruct, toTomlString } from "../../core/toml.ts";
import { ProfileError } from "./errors.ts";

/// The profile used when neither `OMZ_PROFILE` nor `current` names one.
export const DEFAULT_PROFILE = "default";

const VALUE = Symbol("secret");
const REDACTED = "Secret(***)";

/// A credential that never shows up in logs: `String`, `JSON.stringify` and `console.log` print `Secret(***)`.
export class Secret {
  private readonly [VALUE]: string;

  constructor(value: string) {
    this[VALUE] = value;
  }

  expose(): string {
    return this[VALUE];
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return REDACTED;
  }
}

/// One server. An empty value in the file counts as absent.
/// On disk the keys are `url`, `fingerprint`, `api_key`, `setup_token` and `session`.
export interface Profile {
  url: string;
  fingerprint?: string;
  apiKey?: Secret;
  setupToken?: Secret;
  session?: Secret;
}

/// The `OMZ_*` variables that win over the file.
export class Overrides {
  profile?: string;
  url?: string;
  apiKey?: Secret;
  fingerprint?: string;

  constructor(init: { profile?: string; url?: string; apiKey?: Secret; fingerprint?: string } = {}) {
    if (init.profile !== undefined) this.profile = init.profile;
    if (init.url !== undefined) this.url = init.url;
    if (init.apiKey !== undefined) this.apiKey = init.apiKey;
    if (init.fingerprint !== undefined) this.fingerprint = init.fingerprint;
  }

  /// Reads `OMZ_PROFILE`, `OMZ_URL`, `OMZ_API_KEY` and `OMZ_FINGERPRINT`; empty values count as unset.
  static fromEnv(): Overrides {
    const apiKey = variable("OMZ_API_KEY");
    return new Overrides({
      profile: variable("OMZ_PROFILE"),
      url: variable("OMZ_URL"),
      apiKey: apiKey === undefined ? undefined : new Secret(apiKey),
      fingerprint: variable("OMZ_FINGERPRINT"),
    });
  }
}

/// An environment variable; an empty value counts as unset.
function variable(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === "" ? undefined : value;
}

/// The profile a command runs with, after overrides.
export interface Resolved {
  name: string;
  profile: Profile;
}

/// Orders names as Rust's `String` does: by their UTF-8 bytes.
export function compareNames(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/// A `Map` that iterates in name order, as the Rust `BTreeMap` does.
class ProfileMap extends Map<string, Profile> {
  override set(key: string, value: Profile): this {
    if (super.has(key) || super.size === 0) {
      return super.set(key, value);
    }
    let last: string | undefined;
    for (const name of super.keys()) last = name;
    if (last !== undefined && compareNames(last, key) < 0) {
      return super.set(key, value);
    }
    const entries = [...super.entries(), [key, value] as [string, Profile]];
    entries.sort(([a], [b]) => compareNames(a, b));
    super.clear();
    for (const [name, profile] of entries) super.set(name, profile);
    return this;
  }
}

/// `Path::join` for a relative `part`: no normalization, one separator.
function join(base: string, part: string): string {
  if (base === "") return part;
  return base.endsWith("/") ? `${base}${part}` : `${base}/${part}`;
}

/// `$XDG_CONFIG_HOME/omegastar-zero/profiles.toml`, else `~/.config/omegastar-zero/profiles.toml`.
export function defaultPath(): string {
  return pathFrom(process.env.XDG_CONFIG_HOME, process.env.HOME);
}

/// `defaultPath` for given values of `XDG_CONFIG_HOME` and `HOME`.
export function pathFrom(xdgConfigHome?: string | null, home?: string | null): string {
  let config: string;
  if (xdgConfigHome != null && xdgConfigHome.startsWith("/")) {
    config = xdgConfigHome;
  } else if (home != null) {
    config = join(home, ".config");
  } else {
    throw new ProfileError({ kind: "no_home" });
  }
  return join(join(config, "omegastar-zero"), "profiles.toml");
}

/// `Path::with_extension(extension)`.
function withExtension(path: string, extension: string): string {
  const trimmed = path.replace(/(?<=[^/])\/+$/, "");
  const slash = trimmed.lastIndexOf("/");
  const dir = trimmed.slice(0, slash + 1);
  const name = trimmed.slice(slash + 1);
  if (name === "" || name === "." || name === "..") return path;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  return `${dir}${stem}.${extension}`;
}

/// `Path::parent` for the directory to create; `undefined` for a root or an empty path.
function parentOf(path: string): string | undefined {
  const trimmed = path.replace(/\/+$/, "");
  if (trimmed === "") return undefined;
  const slash = trimmed.lastIndexOf("/");
  if (slash < 0) return "";
  const parent = trimmed.slice(0, slash).replace(/\/+$/, "");
  return parent === "" ? "/" : parent;
}

/// The whole profile file.
export class Profiles {
  current?: string;
  /// Iterates in name order, like the Rust `BTreeMap`; written sorted in any case.
  profiles: Map<string, Profile>;

  constructor(init: { current?: string; profiles?: Iterable<readonly [string, Profile]> } = {}) {
    if (init.current !== undefined) this.current = init.current;
    this.profiles = new ProfileMap();
    for (const [name, profile] of init.profiles ?? []) this.profiles.set(name, profile);
  }

  /// Reads the file at `defaultPath`; a missing file is an empty one.
  static load(): Profiles {
    return Profiles.loadFrom(defaultPath());
  }

  /// Reads `path`; a missing file is an empty one.
  static loadFrom(path: string): Profiles {
    let text: string;
    try {
      // `fs::read_to_string`: invalid UTF-8 is a read error, and a byte order mark stays in the text.
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
    } catch (error) {
      if ((error as { code?: unknown }).code === "ENOENT") {
        return new Profiles();
      }
      throw new ProfileError({ kind: "read", path, cause: error });
    }
    try {
      return fromToml(text);
    } catch (error) {
      throw new ProfileError({ kind: "parse", path, cause: error });
    }
  }

  /// Writes the file at `defaultPath`, as `saveTo` does.
  save(): void {
    this.saveTo(defaultPath());
  }

  /// Writes the file with mode 0600, creating its directory; a reader never sees half a file.
  saveTo(path: string): void {
    let text: string;
    try {
      text = toTomlString(
        new TomlStruct([
          ["current", this.current ?? undefined],
          [
            "profiles",
            new Map(
              [...this.profiles].map(([name, p]) => [
                name,
                new TomlStruct([
                  ["url", p.url],
                  ["fingerprint", p.fingerprint],
                  ["api_key", p.apiKey?.expose()],
                  ["setup_token", p.setupToken?.expose()],
                  ["session", p.session?.expose()],
                ]),
              ]),
            ),
          ],
        ]),
      );
    } catch (error) {
      throw new ProfileError({ kind: "encode", cause: error });
    }
    try {
      const dir = parentOf(path);
      if (dir !== undefined && dir !== "") {
        mkdirSync(dir, { recursive: true });
      }
      const temp = withExtension(path, "toml.tmp");
      const fd = openSync(temp, "w", 0o600);
      try {
        const bytes = Buffer.from(text, "utf8");
        let written = 0;
        while (written < bytes.length) {
          written += writeSync(fd, bytes, written, bytes.length - written);
        }
      } finally {
        closeSync(fd);
      }
      renameSync(temp, path);
    } catch (error) {
      throw new ProfileError({ kind: "write", path, cause: error });
    }
  }

  /// The profile `current` names, or `DEFAULT_PROFILE` when `current` is unset.
  currentProfile(): Profile | undefined {
    return this.profiles.get(this.current ?? DEFAULT_PROFILE);
  }

  /// Adds or replaces profile `name` and makes it the current one.
  upsert(name: string, profile: Profile): void {
    this.profiles.set(name, profile);
    this.current = name;
  }

  /// Name of the profile in use: the override, else `current`, else `DEFAULT_PROFILE`.
  currentName(overrides: Overrides): string {
    return overrides.profile ?? this.current ?? DEFAULT_PROFILE;
  }

  /// The profile in use with the `OMZ_*` overrides applied.
  /// `OMZ_URL` alone is enough to run without a file.
  resolve(overrides: Overrides): Resolved {
    const name = this.currentName(overrides);
    const saved = this.profiles.get(name);
    let profile: Profile;
    if (saved !== undefined) {
      profile = { ...saved };
    } else if (overrides.url !== undefined) {
      profile = { url: "" };
    } else if (overrides.profile !== undefined || this.profiles.size > 0) {
      throw new ProfileError({ kind: "unknown_profile", name });
    } else {
      throw new ProfileError({ kind: "no_server" });
    }
    if (overrides.url !== undefined) {
      profile.url = overrides.url;
    }
    if (overrides.apiKey !== undefined) {
      profile.apiKey = overrides.apiKey;
    }
    if (overrides.fingerprint !== undefined) {
      profile.fingerprint = overrides.fingerprint;
    }
    if (profile.url === "") {
      throw new ProfileError({ kind: "no_server" });
    }
    return { name, profile };
  }
}

// Deserialization applies the profile structs' serde rules.

/// `deserialize_with = "blank"`: a string, and an empty one counts as absent.
const blank = z.string().transform((text) => (text === "" ? undefined : text));
const secret = blank.transform((text) => (text === undefined ? undefined : new Secret(text)));

/// `Profile`: every field has a default and unknown keys are ignored (no `deny_unknown_fields`).
const ProfileSchema = struct({
  url: z.string().default(""),
  fingerprint: blank.optional(),
  api_key: secret.optional(),
  setup_token: secret.optional(),
  session: secret.optional(),
}).transform(camel);

/// `current` is an `Option<String>`. `profiles` is a `BTreeMap<String, Profile>`.
/// TOML entries are read one at a time, so `__proto__` is an ordinary profile name.
const ProfilesSchema = struct({
  current: z.string().optional(),
  profiles: z
    .custom<Record<string, unknown>>(isTable, "expected a table of profiles")
    .transform((table) => Object.entries(table).map(([name, value]) => [name, ProfileSchema.parse(value) as Profile] as const))
    .optional(),
});

function fromToml(text: string): Profiles {
  const { current, profiles } = decodeToml(text, ProfilesSchema);
  return new Profiles({ ...(current === undefined ? {} : { current }), profiles: profiles ?? [] });
}

