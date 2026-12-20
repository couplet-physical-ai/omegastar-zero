// The `omzero` command tree from Rust's `main.rs` is declared as data.
// `argv.ts` parses the data with commander and produces typed values for command modules.
// Help text comes from the Rust doc comments.

import pkg from "../../package.json" with { type: "json" };

import type { AccountCommand, LoginArgs, PasskeysCommand, PasswordArgs, ProfileCommand } from "./account.ts";
import type { AdminCommand } from "./admin_cmd.ts";
import { type ArgDef, type ArgMatches, type CommandDef, type Env, type GroupDef, tryParse } from "./argv.ts";
import type { Args as InstallArgs } from "./install.ts";
import type { ModulesCommand } from "./modules_cmd.ts";
import type {
  CertificateCommand,
  DomainCommand,
  GoogleCommand,
  HostnamesCommand,
  ServerCommand,
} from "./server_cmd.ts";
import type { DomainStep, SetupCommand, Sso } from "./setup_cmd.ts";
import type { Args as StatusArgs } from "./status.ts";
import type { SelfUpdateArgs, SettingsCommand, UpdateCommand } from "./update_cmd.ts";
import * as values from "./values.ts";

/** `CARGO_PKG_VERSION`: the version in server/package.json. */
export const VERSION: string = pkg.version;

/** `omz_core::config::DEFAULT_PATH`, kept here so parsing does not load the server's config code. */
export const DEFAULT_CONFIG_PATH = "/etc/omegastar-zero/server.toml";

// the typed values of main.rs

/** `#[derive(Parser)] struct Cli`. */
export interface Cli {
  /** Print raw JSON answers instead of tables */
  json: boolean;
  /** Local root access to the server on this machine; automatic for root there */
  local: boolean;
  command: Command;
}

/** `#[derive(Subcommand)] enum Command` of main.rs. */
export type Command =
  | { kind: "Serve"; config: string }
  | { kind: "Version" }
  | { kind: "Install"; value: InstallArgs }
  | { kind: "Uninstall"; value: UninstallArgs }
  | { kind: "Pair" }
  | { kind: "Status"; value: StatusArgs }
  | { kind: "Mcp"; action?: McpAction }
  | { kind: "Login"; value: LoginArgs }
  | { kind: "Logout"; name?: string }
  | { kind: "Account"; command: AccountCommand }
  | { kind: "Admin"; command: AdminCommand }
  | { kind: "Profile"; command: ProfileCommand }
  | { kind: "Setup"; command: SetupCommand }
  | { kind: "Server"; command: ServerCommand }
  | { kind: "Modules"; command: ModulesCommand }
  | { kind: "Api"; method: string; path: string; data?: string; file: string[]; field: string[] }
  | { kind: "SelfUpdate"; value: SelfUpdateArgs }
  | { kind: "UpdateFinish"; job: string }
  | { kind: "Dynamic"; value: string[] };

/** `#[derive(Subcommand)] enum McpAction`. */
export type McpAction = { kind: "Config" };

// derive helpers

type Extra = Omit<ArgDef, "id">;

/** `--kebab-case` of a field name. */
function kebab(id: string): string {
  return id.replaceAll("_", "-");
}

/** A `bool` field with `#[arg(long)]`. */
function flag(id: string, help?: string, extra: Extra = {}): ArgDef {
  return { id, long: kebab(id), action: "SetTrue", ...(help === undefined ? {} : { help }), ...extra };
}

/** An `Option<T>` / `T` field with `#[arg(long)]`. */
function opt(id: string, help?: string, extra: Extra = {}): ArgDef {
  return { id, long: kebab(id), action: "Set", valueName: id.toUpperCase(), ...(help === undefined ? {} : { help }), ...extra };
}

/** A positional field; `required` when it is not an `Option`. */
function pos(id: string, help: string | undefined, required: boolean, extra: Extra = {}): ArgDef {
  return { id, action: "Set", valueName: id.toUpperCase(), required, ...(help === undefined ? {} : { help }), ...extra };
}

/** The group clap's derive gives every struct: its fields, any number of them. */
function structGroup(id: string, args: readonly ArgDef[]): GroupDef[] {
  return args.length === 0 ? [] : [{ id, args: args.map((a) => a.id), multiple: true }];
}

/** A struct variant or a unit variant of a `Subcommand` enum. */
function variant(name: string, group: string, about: string, args: readonly ArgDef[] = [], extra: Partial<CommandDef> = {}): CommandDef {
  return { name, about, args, groups: structGroup(group, args), ...extra };
}

/** A `#[command(subcommand)]` field: required unless it is an `Option`. */
function subcommands(commands: readonly CommandDef[], required: boolean, external = false): Partial<CommandDef> {
  return {
    subcommands: commands,
    ...(required ? { subcommandRequired: true } : {}),
    ...(external ? { allowExternalSubcommands: true } : {}),
  };
}

function str(m: ArgMatches, id: string): string {
  return m.one<string>(id) ?? "";
}

function num(m: ArgMatches, id: string): number {
  return m.one<number>(id) ?? 0;
}

/** The subcommand of `m`; the parse guarantees one where it is required. */
function sub(m: ArgMatches): { name: string; matches: ArgMatches } {
  const s = m.subcommand;
  if (s === undefined) throw new Error("internal error: a required subcommand is missing");
  return s;
}

function unknown(name: string): never {
  throw new Error(`internal error: unknown subcommand ${name}`);
}

// install.rs, status.rs

/** `install::Args`. */
export const INSTALL_ARGS: readonly ArgDef[] = [
  opt("public_ip", "Public IP address clients reach this server at; skips looking it up", { parser: values.IP_ADDR }),
  opt("port", "HTTPS port of the server [default: 7443]", { parser: values.U16 }),
  flag("yes", "Install without asking for confirmation"),
  flag("watch", "Follow the progress of the server on this machine without installing anything"),
  flag("plain", "Print progress as plain lines instead of the full-screen view"),
  flag("no_follow", "Print the pairing code and the install link and exit, without following setup"),
  opt("k3s_config", "The K3s credentials file [default: /etc/rancher/k3s/k3s.yaml]", { parser: values.PATH }),
  opt("namespace", "The K3s namespace of the services [default: omz]"),
];

export function installArgs(m: ArgMatches): InstallArgs {
  return {
    publicIp: m.one<string>("public_ip"),
    port: m.one<number>("port"),
    yes: m.flag("yes"),
    watch: m.flag("watch"),
    plain: m.flag("plain"),
    noFollow: m.flag("no_follow"),
    k3sConfig: m.one<string>("k3s_config"),
    namespace: m.one<string>("namespace"),
  };
}

const STATUS_ARGS: readonly ArgDef[] = [
  flag("watch", "Follow the setup progress until it is done"),
  flag("plain", "With --watch, print plain lines instead of the full-screen view"),
];

/** `omzero uninstall`'s arguments. */
export interface UninstallArgs {
  yes: boolean;
  keepDatabase: boolean;
  k3s: boolean;
  config: string;
}

const UNINSTALL_ARGS: readonly ArgDef[] = [
  flag("yes", "Remove it; without this flag the command only lists what it would remove"),
  flag("keep-database", "Leave the database as it is"),
  flag("k3s", "Also remove K3s, with its own uninstall script"),
  opt("config", "Config file of the server", { env: "OMZ_CONFIG", defaultValue: DEFAULT_CONFIG_PATH, parser: values.PATH }),
];

// account.rs

const LOGIN_ARGS: readonly ArgDef[] = [
  pos("target", "The server's URL, or a pairing code (`OMZ1-…`) that also pins its certificate", false),
  opt("url", "The server's URL (the same as the first argument)"),
  opt(
    "fingerprint",
    "Pinned SHA-256 of the server certificate; without it, a certificate no trusted authority signed is shown for confirmation",
  ),
  flag("yes", "Trust the certificate shown without asking"),
  opt("email", "Your email, to sign in with your password", { requiredUnlessPresent: ["passkey", "google", "api_key"] }),
  opt("password", "Your password; asked for when not given", { env: "OMZ_PASSWORD" }),
  opt(
    "new_password",
    "The new password to choose when yours is temporary, as after an admin reset; asked for when needed and not given",
    { env: "OMZ_NEW_PASSWORD" },
  ),
  flag("passkey", "Sign in with a passkey: opens the system browser and waits until you are done there", {
    conflictsWith: ["email", "google"],
  }),
  flag("google", "Sign in with Google in the system browser", { conflictsWith: ["email"] }),
  opt(
    "api_key",
    "Save this API key, made in the app, instead of signing in; `-` reads it from standard input, so it stays out of the shell history. It is checked first, and the profile becomes the current one only when none is",
    { conflictsWith: ["email", "passkey", "google"] },
  ),
  opt("profile", "Profile name; the server's host by default"),
];

const LOGIN_GROUPS: readonly GroupDef[] = [
  ...structGroup("LoginArgs", LOGIN_ARGS),
  { id: "server", args: ["target", "url"], required: true },
];

function loginArgs(m: ArgMatches): LoginArgs {
  return {
    target: m.one<string>("target"),
    url: m.one<string>("url"),
    fingerprint: m.one<string>("fingerprint"),
    yes: m.flag("yes"),
    email: m.one<string>("email"),
    password: m.one<string>("password"),
    newPassword: m.one<string>("new_password"),
    passkey: m.flag("passkey"),
    google: m.flag("google"),
    apiKey: m.one<string>("api_key"),
    profile: m.one<string>("profile"),
  };
}

const PASSWORD_ARGS: readonly ArgDef[] = [
  flag("remove", "Stop using a password and sign in with passkeys only; needs a passkey", {
    conflictsWith: ["current", "new"],
  }),
  opt("current", "Your current password; asked for when you have one and it is not given", {
    env: "OMZ_PASSWORD",
  }),
  opt("new", "The new password; asked for twice when not given", { env: "OMZ_NEW_PASSWORD" }),
];

function passwordArgs(m: ArgMatches): PasswordArgs {
  return { remove: m.flag("remove"), current: m.one<string>("current"), new: m.one<string>("new") };
}

const PASSKEY_ID = "The passkey's id, from `omzero account passkeys list`";

const PASSKEYS_COMMANDS: readonly CommandDef[] = [
  variant("list", "List", "List your passkeys"),
  variant("add", "Add", "Add a passkey: opens the system browser, where you sign in and create it"),
  variant("rename", "Rename", 'Rename a passkey, e.g. `omzero account passkeys rename <id> "Work laptop"`', [
    pos("id", PASSKEY_ID, true),
    pos("label", "Its new name", true),
  ]),
  variant("delete", "Delete", "Delete a passkey; refused when it is your only way to sign in", [pos("id", PASSKEY_ID, true)]),
];

function passkeysCommand(m: ArgMatches): PasskeysCommand {
  const { name, matches: s } = sub(m);
  switch (name) {
    case "list":
      return { kind: "List" };
    case "add":
      return { kind: "Add" };
    case "rename":
      return { kind: "Rename", id: str(s, "id"), label: str(s, "label") };
    case "delete":
      return { kind: "Delete", id: str(s, "id") };
    default:
      return unknown(name);
  }
}

const ACCOUNT_COMMANDS: readonly CommandDef[] = [
  variant("show", "Show", "Show how you sign in: password, passkeys and linked accounts"),
  {
    name: "password",
    about: "Change your password, set one on a passkey-only account, or stop using one with --remove",
    args: PASSWORD_ARGS,
    groups: structGroup("PasswordArgs", PASSWORD_ARGS),
  },
  variant("passkeys", "Passkeys", "List, add, rename and delete your passkeys", [], subcommands(PASSKEYS_COMMANDS, true)),
];

function accountCommand(m: ArgMatches): AccountCommand {
  const { name, matches: s } = sub(m);
  switch (name) {
    case "show":
      return { kind: "Show" };
    case "password":
      return { kind: "Password", value: passwordArgs(s) };
    case "passkeys":
      return { kind: "Passkeys", command: passkeysCommand(s) };
    default:
      return unknown(name);
  }
}

const PROFILE_NAME = "The profile's name, from `omzero profile list`";

const PROFILE_COMMANDS: readonly CommandDef[] = [
  variant("list", "List", "List profiles; `*` marks the current one"),
  variant("use", "Use", "Make a profile the current one", [pos("name", PROFILE_NAME, true)]),
  variant("show", "Show", "Show a profile, the current one by default, with its secrets shortened", [
    pos("name", "The profile's name; the current profile when left out", false),
  ]),
  variant("remove", "Remove", "Forget a profile", [pos("name", PROFILE_NAME, true)]),
];

function profileCommand(m: ArgMatches): ProfileCommand {
  const { name, matches: s } = sub(m);
  switch (name) {
    case "list":
      return { kind: "List" };
    case "use":
      return { kind: "Use", name: str(s, "name") };
    case "show":
      return { kind: "Show", name: s.one<string>("name") };
    case "remove":
      return { kind: "Remove", name: str(s, "name") };
    default:
      return unknown(name);
  }
}

// admin_cmd.rs

const ADMIN_COMMANDS: readonly CommandDef[] = [
  variant(
    "reset-password",
    "ResetPassword",
    "Reset someone's password and print a temporary one they change at their next sign-in",
    [
      pos("email", "The person's email", true),
      opt("password", "The new password; the server makes one up when not given"),
      flag("permanent", "Keep the password: no change needed at the next sign-in"),
    ],
  ),
  variant("clear-passkeys", "ClearPasskeys", "Remove all of someone's passkeys, as after a lost device; their password stays", [
    pos("email", "The person's email", true),
  ]),
];

function adminCommand(m: ArgMatches): AdminCommand {
  const { name, matches: s } = sub(m);
  switch (name) {
    case "reset-password":
      return {
        kind: "ResetPassword",
        email: str(s, "email"),
        password: s.one<string>("password"),
        permanent: s.flag("permanent"),
      };
    case "clear-passkeys":
      return { kind: "ClearPasskeys", email: str(s, "email") };
    default:
      return unknown(name);
  }
}

// setup_cmd.rs

const DOMAIN_STEP: readonly ArgDef[] = [
  pos("domain", "e.g. work.example.com", false, { requiredUnlessPresent: ["skip"], conflictsWith: ["skip"] }),
  flag("skip", "Keep using the server's address, with no domain"),
  flag("no_meetings", "Do not turn on Meetings at meet.<domain> when setup completes", { conflictsWith: ["skip"] }),
];

const SSO_ARGS: readonly ArgDef[] = [
  opt("google_client_id", "OAuth client ID, ….apps.googleusercontent.com", {
    requiredUnlessPresent: ["skip"],
    requires: ["google_client_secret"],
  }),
  opt("google_client_secret", "OAuth client secret", { env: "OMZ_GOOGLE_CLIENT_SECRET" }),
  flag("skip", "Leave Google sign-in for later", { conflictsWith: ["google_client_id", "google_client_secret"] }),
];

const SETUP_COMMANDS: readonly CommandDef[] = [
  variant("pair", "Pair", "Reach a server in setup mode with the pairing code it printed, and save it as a profile", [
    pos("code", "The pairing code (`OMZ1-…`) the server printed", true),
    opt("profile", "Profile name; the server's host by default"),
  ]),
  variant("database", "Database", "Give the server its PostgreSQL connection string", [
    pos("dsn", "e.g. postgres://user:password@db.example.com:5432/omz", true),
  ]),
  {
    name: "domain",
    about: "Domain name for the server, or --skip to keep using its address",
    args: DOMAIN_STEP,
    groups: structGroup("DomainStep", DOMAIN_STEP),
  },
  {
    name: "sso",
    about: "Configure Google sign-in, or leave it for later with --skip",
    args: SSO_ARGS,
    groups: structGroup("Sso", SSO_ARGS),
  },
  variant("admin", "Admin", "Create the first admin; saves the returned API key in the profile", [
    opt("name", "The admin's full name", { required: true }),
    opt("email", "The admin's email, to sign in with", { required: true }),
    opt("password", "The admin's password", { required: true, env: "OMZ_PASSWORD" }),
  ]),
  variant(
    "status",
    "Status",
    "Show the setup steps; with --wait, follow them until the server needs input or is done",
    [
      flag("wait", "Follow the steps until the server needs input or is done"),
      opt("timeout", "Give up waiting after this many seconds", { parser: values.U64, defaultValue: "1800" }),
    ],
  ),
  variant("retry", "Retry", "Run a failed step again; input steps wait for their input again", [
    pos("step", "The failed step's id, as `omzero setup status --json` names it, such as zulip", true),
  ]),
];

function setupCommand(m: ArgMatches): SetupCommand {
  const { name, matches: s } = sub(m);
  switch (name) {
    case "pair":
      return { kind: "Pair", code: str(s, "code"), profile: s.one<string>("profile") };
    case "database":
      return { kind: "Database", dsn: str(s, "dsn") };
    case "domain": {
      const step: DomainStep = { domain: s.one<string>("domain"), skip: s.flag("skip"), noMeetings: s.flag("no_meetings") };
      return { kind: "Domain", value: step };
    }
    case "sso": {
      const sso: Sso = {
        googleClientId: s.one<string>("google_client_id"),
        googleClientSecret: s.one<string>("google_client_secret"),
        skip: s.flag("skip"),
      };
      return { kind: "Sso", value: sso };
    }
    case "admin":
      return { kind: "Admin", name: str(s, "name"), email: str(s, "email"), password: str(s, "password") };
    case "status":
      return { kind: "Status", wait: s.flag("wait"), timeout: num(s, "timeout") };
    case "retry":
      return { kind: "Retry", step: str(s, "step") };
    default:
      return unknown(name);
  }
}

// update_cmd.rs

const SETTINGS_COMMANDS: readonly CommandDef[] = [
  variant("set", "Set", "Change the settings; what you leave out stays as it is", [
    opt("check", "Look for new releases on a schedule: on or off", { parser: values.BOOLISH }),
    opt("check_every_hours", "Hours between checks, 1 to 24", { parser: values.rangedI64(1n, 24n) }),
    opt("auto_install", "Install new releases without asking, in the maintenance window: on or off", {
      parser: values.BOOLISH,
    }),
    opt("window", "The maintenance window's start, HH:MM in the server's local time"),
  ]),
];

/** `update_cmd::UpdateCommand`. */
export const UPDATE_COMMANDS: readonly CommandDef[] = [
  variant("status", "Status", "Show the version the server runs, the latest release, the last update and the settings"),
  variant("check", "Check", "Look for a new release now"),
  variant(
    "apply",
    "Apply",
    "Install the latest release now: download, check, switch, restart, roll back when it does not come up",
    [
      opt("version", "The version you expect; stops when the latest release is another one"),
      flag("no_wait", "Return once the update started instead of following it"),
      opt("timeout", "How long to follow it, in seconds", { parser: values.U64, defaultValue: "900" }),
    ],
  ),
  variant(
    "settings",
    "Settings",
    "Show how the server looks for and installs updates; `settings set` changes it",
    [],
    subcommands(SETTINGS_COMMANDS, false),
  ),
];

function settingsCommand(m: ArgMatches): SettingsCommand | undefined {
  const s = m.subcommand;
  if (s === undefined) return undefined;
  if (s.name !== "set") return unknown(s.name);
  return {
    kind: "Set",
    check: s.matches.one<boolean>("check"),
    checkEveryHours: s.matches.one<number>("check_every_hours"),
    autoInstall: s.matches.one<boolean>("auto_install"),
    window: s.matches.one<string>("window"),
  };
}

/** The `UpdateCommand` of a command whose subcommand it is. */
export function updateCommand(m: ArgMatches): UpdateCommand {
  const { name, matches: s } = sub(m);
  switch (name) {
    case "status":
      return { kind: "Status" };
    case "check":
      return { kind: "Check" };
    case "apply":
      return { kind: "Apply", version: s.one<string>("version"), noWait: s.flag("no_wait"), timeout: num(s, "timeout") };
    case "settings":
      return { kind: "Settings", command: settingsCommand(s) };
    default:
      return unknown(name);
  }
}

// server_cmd.rs

const DOMAIN_COMMANDS: readonly CommandDef[] = [
  variant("show", "Show", "Show the domain, certificate status, Google sign-in and service hosts"),
  variant("check", "Check", "Check that a domain points to this server and port 443 is open, with what to fix", [
    pos("domain", "e.g. work.example.com", true),
    flag("no_meetings", "Leave out the advice Meetings needs"),
  ]),
  variant("set", "Set", "Set or change the domain; certificates come from Let's Encrypt without a restart", [
    pos("domain", "e.g. work.example.com", true),
    flag("skip_checks", "Set it even when the check fails, e.g. on a private network with your own certificate"),
    flag("no_meetings", "Do not turn on Meetings at meet.<domain>", { conflictsWith: ["meetings"] }),
    flag("meetings", "Turn on Meetings even when the domain stays the same"),
    flag("no_wait", "Return at once instead of waiting for the certificate and the services"),
    opt("timeout", "How long to wait, in seconds", { parser: values.U64, defaultValue: "180" }),
  ]),
  variant("remove", "Remove", "Remove the domain: back to the address and the pinned certificate", [
    flag("no_wait", "Return at once instead of waiting for the certificate and the services"),
    opt("timeout", "How long to wait, in seconds", { parser: values.U64, defaultValue: "180" }),
  ]),
];

function domainCommand(m: ArgMatches): DomainCommand {
  const { name, matches: s } = sub(m);
  switch (name) {
    case "show":
      return { kind: "Show" };
    case "check":
      return { kind: "Check", domain: str(s, "domain"), noMeetings: s.flag("no_meetings") };
    case "set":
      return {
        kind: "Set",
        domain: str(s, "domain"),
        skipChecks: s.flag("skip_checks"),
        noMeetings: s.flag("no_meetings"),
        meetings: s.flag("meetings"),
        noWait: s.flag("no_wait"),
        timeout: num(s, "timeout"),
      };
    case "remove":
      return { kind: "Remove", noWait: s.flag("no_wait"), timeout: num(s, "timeout") };
    default:
      return unknown(name);
  }
}

const CERTIFICATE_COMMANDS: readonly CommandDef[] = [
  variant("set", "Set", "Use your own certificate for the DNS names it covers", [
    opt("cert", "The certificate chain in PEM, leaf first", { required: true, parser: values.PATH }),
    opt("key", "Its private key in PEM", { required: true, parser: values.PATH }),
  ]),
  variant("remove", "Remove", "Stop using the uploaded certificate"),
  variant(
    "rotate-pinned",
    "RotatePinned",
    "Replace the pinned self-signed certificate; every paired client must pin the new fingerprint",
  ),
];

function certificateCommand(m: ArgMatches): CertificateCommand {
  const { name, matches: s } = sub(m);
  switch (name) {
    case "set":
      return { kind: "Set", cert: str(s, "cert"), key: str(s, "key") };
    case "remove":
      return { kind: "Remove" };
    case "rotate-pinned":
      return { kind: "RotatePinned" };
    default:
      return unknown(name);
  }
}

const GOOGLE_COMMANDS: readonly CommandDef[] = [
  variant("set", "Set", "Turn on Google sign-in; the redirect URI to allow is in `omzero server domain show`", [
    opt("client_id", "OAuth client ID, ….apps.googleusercontent.com", { required: true }),
    opt("client_secret", "OAuth client secret; read from standard input when absent", {
      env: "OMZ_GOOGLE_CLIENT_SECRET",
    }),
  ]),
  variant("remove", "Remove", "Turn off Google sign-in"),
];

function googleCommand(m: ArgMatches): GoogleCommand {
  const { name, matches: s } = sub(m);
  switch (name) {
    case "set":
      return { kind: "Set", clientId: str(s, "client_id"), clientSecret: s.one<string>("client_secret") };
    case "remove":
      return { kind: "Remove" };
    default:
      return unknown(name);
  }
}

const HOSTNAMES_COMMANDS: readonly CommandDef[] = [
  variant("list", "List", "List the service hosts"),
  variant("set", "Set", "Give a service its own host, e.g. `set erp --prefix erp --upstream 10.0.0.5:8080`", [
    pos("service", "The service's id", true),
    opt("prefix", "One DNS label: served at <prefix>.<domain>", { required: true }),
    opt("upstream", "Where the service listens for plain HTTP: host:port", { required: true }),
    opt("port", "Dedicated port without a domain; the lowest free one from 7446 when absent", { parser: values.U16 }),
  ]),
  variant("remove", "Remove", "Stop serving a service at its own host and port", [pos("service", "The service's id", true)]),
];

function hostnamesCommand(m: ArgMatches): HostnamesCommand {
  const { name, matches: s } = sub(m);
  switch (name) {
    case "list":
      return { kind: "List" };
    case "set":
      return {
        kind: "Set",
        service: str(s, "service"),
        prefix: str(s, "prefix"),
        upstream: str(s, "upstream"),
        port: s.one<number>("port"),
      };
    case "remove":
      return { kind: "Remove", service: str(s, "service") };
    default:
      return unknown(name);
  }
}

/** `server_cmd::ServerCommand`, with `Api` as its external subcommand. */
export const SERVER_COMMANDS: Partial<CommandDef> = subcommands(
  [
    variant(
      "domain",
      "Domain",
      "The server's domain and its certificate: show, check, set or remove",
      [],
      subcommands(DOMAIN_COMMANDS, true),
    ),
    variant(
      "certificate",
      "Certificate",
      "Use your own certificate instead of Let's Encrypt, or stop using it",
      [],
      subcommands(CERTIFICATE_COMMANDS, true),
    ),
    variant(
      "google",
      "Google",
      "Google sign-in: turn on with an OAuth client, or turn off",
      [],
      subcommands(GOOGLE_COMMANDS, true),
    ),
    variant(
      "hostnames",
      "Hostnames",
      "Services with a host of their own (<prefix>.<domain>, or a dedicated port)",
      [],
      subcommands(HOSTNAMES_COMMANDS, true),
    ),
    variant(
      "update",
      "Update",
      "Updates of the server: status, check, apply (download, switch, restart, roll back) and settings",
      [],
      subcommands(UPDATE_COMMANDS, true),
    ),
    variant("google-lock-off", "GoogleLockOff", "Turn the Google-only sign-in lock off, as root on the server, when nobody can sign in", [
      opt("config", "Config file of the server", { env: "OMZ_CONFIG", defaultValue: DEFAULT_CONFIG_PATH, parser: values.PATH }),
    ]),
  ],
  true,
  true,
);

/** The `ServerCommand` of a command whose subcommand it is. */
export function serverCommand(m: ArgMatches): ServerCommand {
  const { name, matches: s } = sub(m);
  // An external subcommand may carry a known name (`server -- domain`); derive checks for it first.
  if (s.external !== undefined) return { kind: "Api", value: [name, ...s.external] };
  switch (name) {
    case "domain":
      return { kind: "Domain", command: domainCommand(s) };
    case "certificate":
      return { kind: "Certificate", command: certificateCommand(s) };
    case "google":
      return { kind: "Google", command: googleCommand(s) };
    case "hostnames":
      return { kind: "Hostnames", command: hostnamesCommand(s) };
    case "update":
      return { kind: "Update", command: updateCommand(s) };
    case "google-lock-off":
      return { kind: "GoogleLockOff", config: str(s, "config") };
    default:
      return unknown(name);
  }
}

// modules_cmd.rs

const MODULE_ID = "The module's id, from `omzero modules list`";

const MODULES_COMMANDS: readonly CommandDef[] = [
  variant("list", "List", "List the service modules with their status"),
  variant("get", "Get", "Show one service module", [pos("id", MODULE_ID, true)]),
  variant(
    "install",
    "Install",
    "Install a service module from an omz-module.json file, a manifest URL, an image reference or the id of an add-on that `omzero services catalog` lists, such as procure",
    [pos("source", "A manifest file or URL, an image reference or an add-on id", true)],
  ),
  variant("update", "Update", "Redeploy a service module; give a new manifest file, URL or image, or read its source again", [
    pos("id", MODULE_ID, true),
    pos("source", "A new manifest file or URL, or an image reference; its own source when left out", false),
  ]),
  variant("enable", "Enable", "Turn a service module on: its process, routes, operations and UI", [pos("id", MODULE_ID, true)]),
  variant("disable", "Disable", "Turn a service module off; its data stays", [pos("id", MODULE_ID, true)]),
  variant(
    "secret",
    "Secret",
    "Set a declared secret, such as an existing encryption key, and restart the module with it. The value comes from --value or standard input",
    [
      pos("id", MODULE_ID, true),
      pos("name", "The secret's name, as the module declares it", true),
      opt("value", "The secret's value; read from standard input when absent"),
    ],
  ),
  variant("remove", "Remove", "Remove a service module; --purge also drops its database schema, role and secrets", [
    pos("id", MODULE_ID, true),
    flag("purge", "Also drop its database schema, role and secrets"),
  ]),
  variant("logs", "Logs", "Print the last lines a service module wrote", [
    pos("id", MODULE_ID, true),
    opt("lines", "How many lines to print", { parser: values.U32, defaultValue: "200" }),
  ]),
];

function modulesCommand(m: ArgMatches): ModulesCommand {
  const { name, matches: s } = sub(m);
  switch (name) {
    case "list":
      return { kind: "List" };
    case "get":
      return { kind: "Get", id: str(s, "id") };
    case "install":
      return { kind: "Install", source: str(s, "source") };
    case "update":
      return { kind: "Update", id: str(s, "id"), source: s.one<string>("source") };
    case "enable":
      return { kind: "Enable", id: str(s, "id") };
    case "disable":
      return { kind: "Disable", id: str(s, "id") };
    case "secret":
      return { kind: "Secret", id: str(s, "id"), name: str(s, "name"), value: s.one<string>("value") };
    case "remove":
      return { kind: "Remove", id: str(s, "id"), purge: s.flag("purge") };
    case "logs":
      return { kind: "Logs", id: str(s, "id"), lines: num(s, "lines") };
    default:
      return unknown(name);
  }
}

// main.rs

const ROOT_ARGS: readonly ArgDef[] = [
  flag("json", "Print raw JSON answers instead of tables", { global: true }),
  flag("local", "Local root access to the server on this machine; automatic for root there", { global: true }),
];

const API_ARGS: readonly ArgDef[] = [
  pos("method", "HTTP method: GET, POST, PUT, PATCH or DELETE", true),
  pos("path", "Path on the server, with any query string, e.g. /api/v1/people?limit=5", true),
  opt("data", "JSON body, or @file to read it from a file", { conflictsWith: ["file", "field"] }),
  opt("file", "Send a multipart form with this file: `<field>=@<path>`; repeat for more files", {
    action: "Append",
    valueName: "FIELD=@PATH",
  }),
  opt("field", "A text field of the multipart form: `<name>=<value>`; repeat for more", {
    action: "Append",
    valueName: "NAME=VALUE",
  }),
];

/** The whole command line of `omzero`. */
export const CLI: CommandDef = {
  name: "omzero",
  version: VERSION,
  about: "Omegastar Zero: daemon, installer and client",
  afterHelp: [
    "Module commands come from the server, such as `omzero people list`.",
    "`omzero <module> --help` lists a module's commands, and",
    "`omzero <module> <command> --help` explains one.",
    "`--json` prints a command's raw JSON answer instead of a table.",
  ].join("\n"),
  args: ROOT_ARGS,
  groups: structGroup("Cli", ROOT_ARGS),
  ...subcommands(
    [
      variant("serve", "Serve", "Run the server daemon", [
        opt("config", "Config file. A missing file means defaults, with `OMZ_*` environment overrides", {
          env: "OMZ_CONFIG",
          defaultValue: DEFAULT_CONFIG_PATH,
          parser: values.PATH,
        }),
      ]),
      variant("version", "Version", "Print the version"),
      variant("install", "Args", "Install the server on this machine", INSTALL_ARGS),
      variant(
        "uninstall",
        "Args",
        "Remove the server from this machine, with its services and its data in the database; lists it all first",
        UNINSTALL_ARGS,
      ),
      variant("pair", "Pair", "Print the pairing code of the server on this machine"),
      variant("status", "Args", "Show the service and setup state of the server on this machine", STATUS_ARGS),
      variant(
        "mcp",
        "Mcp",
        "Serve MCP on stdio, forwarded to the server's /mcp; `mcp config` prints client snippets",
        [],
        subcommands([variant("config", "Config", "Print MCP client configuration snippets for the current profile")], false),
      ),
      {
        name: "login",
        about:
          "Sign in with a password or a passkey and save a profile with a new personal API key, e.g. `omzero login https://work.example.com --email you@example.com` or `--passkey`",
        args: LOGIN_ARGS,
        groups: LOGIN_GROUPS,
      },
      variant(
        "logout",
        "Logout",
        "Delete the profile's own API key on the server and forget the profile; keys other profiles and agents use stay",
        [pos("name", "The profile; the current one by default", false)],
      ),
      variant("account", "Account", "Your password and passkeys", [], subcommands(ACCOUNT_COMMANDS, true)),
      variant(
        "admin",
        "Admin",
        "Recovery for someone locked out: reset a password, clear passkeys",
        [],
        subcommands(ADMIN_COMMANDS, true),
      ),
      variant("profile", "Profile", "Manage saved servers", [], subcommands(PROFILE_COMMANDS, true)),
      variant("setup", "Setup", "Set up a new server step by step", [], subcommands(SETUP_COMMANDS, true)),
      variant(
        "server",
        "Server",
        "The domain, certificates, Google sign-in and service hosts of a set-up server",
        [],
        SERVER_COMMANDS,
      ),
      variant(
        "modules",
        "Modules",
        "Install, list, update, switch and remove service modules",
        [],
        subcommands(MODULES_COMMANDS, true),
      ),
      variant("api", "Api", "Send one request to the API, e.g. `omzero api GET /api/modules`", API_ARGS),
      variant(
        "self-update",
        "SelfUpdateArgs",
        "Replace this omzero with the latest release's, checked against the release's SHA256SUMS",
        [flag("check", "Only say whether a newer omzero is out")],
      ),
      variant(
        "update-finish",
        "UpdateFinish",
        "The server update unit's step: switch to the downloaded release, restart, check, roll back",
        [opt("job", "The update job the server wrote", { required: true, parser: values.PATH })],
        { hide: true },
      ),
    ],
    true,
    true,
  ),
};

/** `json` / `local`: global flags, set at whichever level they were given. */
function globalFlag(m: ArgMatches, id: string): boolean {
  for (let level: ArgMatches | undefined = m; level !== undefined; level = level.subcommand?.matches) {
    if (level.flag(id)) return true;
  }
  return false;
}

/** The typed `Cli` of root matches. */
export function toCli(m: ArgMatches): Cli {
  return { json: globalFlag(m, "json"), local: globalFlag(m, "local"), command: command(m) };
}

function command(m: ArgMatches): Command {
  const { name, matches: s } = sub(m);
  // An external subcommand may carry a known name (`omzero -- login`); derive checks for it first.
  if (s.external !== undefined) return { kind: "Dynamic", value: [name, ...s.external] };
  switch (name) {
    case "serve":
      return { kind: "Serve", config: str(s, "config") };
    case "version":
      return { kind: "Version" };
    case "install":
      return { kind: "Install", value: installArgs(s) };
    case "uninstall":
      return {
        kind: "Uninstall",
        value: { yes: s.flag("yes"), keepDatabase: s.flag("keep-database"), k3s: s.flag("k3s"), config: str(s, "config") },
      };
    case "pair":
      return { kind: "Pair" };
    case "status":
      return { kind: "Status", value: { watch: s.flag("watch"), plain: s.flag("plain") } };
    case "mcp":
      return s.subcommand === undefined ? { kind: "Mcp" } : { kind: "Mcp", action: { kind: "Config" } };
    case "login":
      return { kind: "Login", value: loginArgs(s) };
    case "logout":
      return { kind: "Logout", name: s.one<string>("name") };
    case "account":
      return { kind: "Account", command: accountCommand(s) };
    case "admin":
      return { kind: "Admin", command: adminCommand(s) };
    case "profile":
      return { kind: "Profile", command: profileCommand(s) };
    case "setup":
      return { kind: "Setup", command: setupCommand(s) };
    case "server":
      return { kind: "Server", command: serverCommand(s) };
    case "modules":
      return { kind: "Modules", command: modulesCommand(s) };
    case "api":
      return {
        kind: "Api",
        method: str(s, "method"),
        path: str(s, "path"),
        data: s.one<string>("data"),
        file: s.many<string>("file"),
        field: s.many<string>("field"),
      };
    case "self-update":
      return { kind: "SelfUpdate", value: { check: s.flag("check") } };
    case "update-finish":
      return { kind: "UpdateFinish", job: str(s, "job") };
    default:
      return unknown(name);
  }
}

/** `Cli::try_parse_from` without the binary name: the typed command line, or a thrown `ParseError`. */
export function parseCli(argv: readonly string[], env: Env = {}): Cli {
  return toCli(tryParse(CLI, argv, env));
}
