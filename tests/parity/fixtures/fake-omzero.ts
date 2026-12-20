// Stand-in `omzero` for CLI tests.
// `FAKE_CLI_VARIANT` selects the behavior:
//
//   changed   rewords one help line and keeps the clap layout.
//   reworded  changes library layout and wording; surface, data, status, and codes stay the same.
//   broken    removes a subcommand, option, and positional; changes output, HTTP status, error code, and error-body field.
//   extra     adds one option to `cat --help`.

const args = process.argv.slice(2);
const variant = process.env.FAKE_CLI_VARIANT ?? "";
const changed = variant === "changed";
const reworded = variant === "reworded";
const broken = variant === "broken";
const out = (text: string) => process.stdout.write(text);
const err = (text: string) => process.stderr.write(text);

function rootHelp(): void {
  if (reworded) {
    out("Usage: omzero [options] [command]\n\nOmegastar Zero, version 0.3.0.\n\nOptions:\n");
    out("  -V, --version   output the version number\n  -h, --help      display help for command\n\n");
    out("Commands:\n  config          where the profile file is\n  status          health of the server\n");
    out("  whoami          the signed-in person\n  help [command]  display help for command\n");
    return;
  }
  out("Omegastar Zero 0.3.0\n\nUsage: omzero <COMMAND>\n\nCommands:\n");
  out("  status   Show the server's health\n");
  out(changed ? "  whoami   Show who you are now\n" : "  whoami   Show who you are\n");
  if (!broken) out("  config   Where the profiles live\n");
}

function catHelp(): void {
  if (reworded) {
    out("Usage: omzero cat [options] <file>\n\nprints a file\n\nArguments:\n  file          the file\n\nOptions:\n");
    out("  --json        JSON output\n  -n, --number  number the lines\n  -h, --help    display help for command\n");
    return;
  }
  out(`Print a file\n\nUsage: omzero cat [OPTIONS]${broken ? "" : " <FILE>"}\n\n`);
  if (!broken) out("Arguments:\n  <FILE>  The file to print\n\n");
  out("Options:\n      --json     Print raw JSON answers instead of tables\n");
  if (!broken) out("  -n, --number   Number the lines\n");
  if (variant === "extra") out("      --verbose  Say more\n");
  out("  -h, --help     Print help\n");
}

const json = args[0] === "--json";
const rest = json ? args.slice(1) : args;

switch (rest[0]) {
  case "--version":
  case "version":
    out("omzero 0.3.0\n");
    break;
  case "--help":
    rootHelp();
    break;
  case "config":
    if (reworded) err("note: no profile yet\n");
    out(`profiles: ${process.env.XDG_CONFIG_HOME}/omegastar-zero/profiles.toml\n${broken ? "home:" : "home: "}${process.env.HOME}\n`);
    break;
  case "whoami":
    out(`id 0193f1d2-7c4e-7a1b-9f00-123456789abc since ${new Date().toISOString()}\n`);
    break;
  case "status":
    if (!process.env.OMZ_URL) {
      err(reworded ? "error: set OMZ_URL, pair, or log in first\n" : "error: no server configured: pair with a server, log in, or set OMZ_URL\n");
      process.exit(1);
    }
    out(`server ${process.env.OMZ_URL} ok, key ${process.env.OMZ_API_KEY ?? "none"}, pin ${process.env.OMZ_FINGERPRINT ?? "none"}\n`);
    break;
  case "cat":
    if (rest[1] === "--help") catHelp();
    else out(await Bun.file(rest[1] ?? "").text());
    break;
  case "get":
    if (broken) err("error: 403 forbidden: people:read required\n");
    else if (reworded) err("error: 404 not_found: no person has this id\nhint: check the id\n");
    else err("error: 404 not_found: person not found\nhint: Check the id or path.\n");
    process.exit(1);
    break;
  case "create": {
    const body = broken
      ? { error: { code: "invalid_body", message: "bad body", fields: { email: "is required" } } }
      : { error: { code: "invalid_body", message: reworded ? "the body is not valid" : "bad body", fields: { name: reworded ? "required" : "is required" } } };
    out(`${JSON.stringify(body)}\n`);
    process.exit(1);
    break;
  }
  default:
    if (reworded) err("Usage: omzero [options] [command]\n");
    err(reworded ? `error: unknown command '${rest[0] ?? ""}'\n` : `error: unrecognized subcommand '${rest[0] ?? ""}'\n`);
    process.exit(2);
}
