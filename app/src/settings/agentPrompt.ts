// The prompt the Connect an agent tab hands to a coding agent. Its commands and snippets follow
// docs/agents/mcp.md and docs/agents/cli.md; change them there and here together.

/** Where the agent connects: the server this app talks to, and the certificate fingerprint the app pins, if any. */
export interface AgentTarget {
  url: string;
  fingerprint: string | null;
}

export interface AgentPromptInput extends AgentTarget {
  /** The new key's token, shown once. */
  key: string;
  /** The key's name in Settings → My API keys. */
  keyName: string;
}

/** The name MCP clients list the server under, as in the docs. */
export const MCP_NAME = "omegastar-zero";

/** The documented CLI install (docs/install.md, docs/agents/cli.md). */
export const CLI_PACKAGE = "https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero.tgz";

const DOCS = "https://github.com/couplet-physical-ai/omegastar-zero/blob/main/docs/agents";

/** The name of a key the tab makes: what it is for, and when, so several agents' keys stay apart. */
export function agentKeyName(now: Date): string {
  return `Coding agent (${now.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })})`;
}

/** `url` without a trailing slash. */
export const baseUrl = (url: string): string => url.replace(/\/+$/, "");

/** The host of `url` as URL parsing writes it, without the brackets of an IPv6 address. */
export function hostName(url: string): string {
  return new URL(url).hostname.replace(/^\[(.*)\]$/, "$1");
}

/**
 * Whether the server pins a self-signed certificate: the app knows its fingerprint, or the app reaches it over HTTPS
 * by IP address. A server gets a certificate a trusted authority signed only for a domain, so an address means
 * the pinned one. URL parsing writes an IPv4 host as four decimal numbers and an IPv6 host in brackets.
 */
export function pinsCertificate(target: AgentTarget): boolean {
  if (target.fingerprint) return true;
  const { protocol, hostname } = new URL(target.url);
  return protocol === "https:" && (hostname.startsWith("[") || /^\d+\.\d+\.\d+\.\d+$/.test(hostname));
}

/** The omzero profile the agent keeps the key in: one of its own, so the person's own profiles stay as they are. */
export const agentProfile = (url: string): string => `${hostName(url)}-agent`;

const indent = (text: string): string =>
  text
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n");

const json = (value: unknown): string => indent(JSON.stringify(value, null, 2));

/** The prompt that connects an agent to the server at `url` with `key`. */
export function agentPrompt(input: AgentPromptInput): string {
  const url = baseUrl(input.url);
  const mcp = `${url}/mcp`;
  const { key, keyName, fingerprint } = input;
  const pinned = pinsCertificate(input);
  const profile = agentProfile(url);
  const env = `OMZ_PROFILE=${profile}`;

  const head = [
    "Connect to my Omegastar Zero server and work there as me, with my permissions.",
    "",
    `Server: ${url}`,
    ...(fingerprint
      ? [`Certificate: self-signed, pinned by its SHA-256 fingerprint ${fingerprint}`]
      : pinned
        ? ["Certificate: self-signed. omzero login shows its SHA-256 fingerprint; ask me to confirm it before you trust it."]
        : []),
    `API key: ${key}`,
    "",
    "Keep the key secret. Never commit it, paste it in chats, issues or pull requests, or print it in logs or command output. " +
      "Keep it only in your MCP settings or the omzero profile below. " +
      `I can delete it in Settings → My API keys, where it is named "${keyName}".`,
  ];

  const http = [
    "## Connect over MCP",
    "",
    `The server speaks MCP over streamable HTTP at ${mcp}. Send the key in an Authorization: Bearer header.`,
    "",
    "Claude Code:",
    indent(`claude mcp add --transport http ${MCP_NAME} ${mcp} --header "Authorization: Bearer ${key}"`),
    "",
    "Other clients that speak HTTP MCP, in their MCP settings:",
    json({ mcpServers: { [MCP_NAME]: { type: "http", url: mcp, headers: { Authorization: `Bearer ${key}` } } } }),
    "",
    "Clients that only run local commands, such as Codex, use omzero mcp after the CLI setup below.",
  ];

  const login = [`omzero login ${url} --api-key ${key}`, ...(fingerprint ? [`--fingerprint ${fingerprint}`] : []), `--profile ${profile}`].join(" ");
  const cli = [
    "## Set up the omzero CLI",
    "",
    pinned
      ? "MCP clients cannot pin a self-signed certificate. omzero can, so connect through it."
      : "For commands in a terminal, and for MCP clients that only run local commands.",
    "",
    "Install it with npm, or with bun add -g and the same URL:",
    indent(`npm install -g ${CLI_PACKAGE}`),
    "",
    "Check the key and save it in a profile of its own:",
    indent(login),
    ...(fingerprint
      ? []
      : pinned
        ? ["If it stops at the certificate, show me the fingerprint it printed. Once I confirm it, run the command again with --fingerprint and that fingerprint."]
        : ["If it says the certificate is not signed by a trusted authority, stop and ask me."]),
    "",
    "Then run commands with that profile, for example:",
    indent(`${env} omzero api GET /api/me\n${env} omzero --help`),
  ];

  const stdio = [
    pinned ? "## Connect over MCP" : "## MCP over stdio",
    "",
    `omzero mcp is a stdio MCP server that forwards to ${mcp} with the profile's key${pinned ? " and pinned certificate" : ""}. Add it as a command:`,
    "",
    "Claude Code:",
    indent(`claude mcp add ${MCP_NAME} --env ${env} -- omzero mcp`),
    "",
    "Codex (~/.codex/config.toml):",
    indent(`[mcp_servers.${MCP_NAME}]\ncommand = "omzero"\nargs = ["mcp"]\nenv = { OMZ_PROFILE = "${profile}" }`),
    "",
    "Cursor (~/.cursor/mcp.json), Claude Desktop and other clients:",
    json({ mcpServers: { [MCP_NAME]: { command: "omzero", args: ["mcp"], env: { OMZ_PROFILE: profile } } } }),
  ];

  const can = [
    "## What you can do",
    "",
    `Every operation of every module that is turned on is an MCP tool and an omzero command, made from ${url}/api/openapi.json. ` +
      "A tool is named after its operation id with underscores, such as people_list or tasks_create, and the command uses the same words, such as omzero people list. " +
      "Start with the whoami and list_modules tools; api_request reaches any path the other tools do not cover. " +
      "Every call runs as me, with my permissions, and lands in the audit log. Ask me before you delete anything or make changes others will see.",
    "",
    `Docs: ${DOCS}/mcp.md and ${DOCS}/cli.md`,
  ];

  const sections = pinned ? [head, cli, stdio, can] : [head, http, cli, stdio, can];
  return `${sections.map((lines) => lines.join("\n")).join("\n\n")}\n`;
}
