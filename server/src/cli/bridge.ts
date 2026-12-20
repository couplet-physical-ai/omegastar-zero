// `omzero mcp`: a stdio MCP server that forwards every message to the profile's `/mcp`,
// so desktop agents can add the server as a command.

import { STATUS_CODES } from "node:http";

import type { PinnedClient, Profile } from "../lib/profile/index.ts";
import { pinnedClient } from "../lib/profile/index.ts";
import { hostOf } from "./account.ts";
import { authorization, resolve } from "./client.ts";
import { chain, context, displayError } from "./errors.ts";
import { jsonText, jsonTextPretty, sortKeys } from "../core/json.ts";
import { get, isObject, parseJson, pointer } from "./json.ts";

const SESSION = "mcp-session-id";
const PROTOCOL = "mcp-protocol-version";

function has(value: unknown, key: string): boolean {
  return isObject(value) && Object.hasOwn(value, key);
}

/// Display of an HTTP status, as `404 Not Found`.
export function statusText(status: number): string {
  return `${status} ${STATUS_CODES[status] ?? "<unknown status code>"}`;
}

/// `HeaderValue::from_str(text).ok()`: bytes 32 and up but 127, and tab.
export function headerValue(text: string): string | undefined {
  for (const byte of new TextEncoder().encode(text)) {
    if (!((byte >= 32 && byte !== 127) || byte === 9)) {
      return undefined;
    }
  }
  return text;
}

export class Bridge {
  readonly url: string;
  readonly http: PinnedClient;
  readonly authorization: string | undefined;
  session: string | undefined;
  protocol: string | undefined;

  constructor(profile: Profile) {
    this.authorization = authorization(profile, "Best");
    this.url = `${profile.url.replace(/\/+$/, "")}/mcp`;
    this.http = pinnedClient(profile.fingerprint);
    this.session = undefined;
    this.protocol = undefined;
  }

  /// Forwards one JSON-RPC message and returns the messages to write back.
  async forward(message: unknown): Promise<unknown[]> {
    try {
      return await this.post(message);
    } catch (error) {
      if (has(message, "id") && has(message, "method")) {
        return [
          {
            jsonrpc: "2.0",
            id: get(message, "id"),
            error: { code: -32603, message: chain(error) },
          },
        ];
      }
      return [];
    }
  }

  async post(message: unknown): Promise<unknown[]> {
    const headers = new Headers();
    headers.set("content-type", "application/json");
    headers.set("accept", "application/json, text/event-stream");
    if (this.authorization !== undefined) {
      headers.set("authorization", this.authorization);
    }
    for (const [name, value] of [
      [SESSION, this.session],
      [PROTOCOL, this.protocol],
    ] as const) {
      if (value !== undefined) {
        headers.set(name, value);
      }
    }
    let response: Response;
    try {
      response = await this.http.fetch(this.url, {
        method: "POST",
        headers,
        body: jsonText(sortKeys(message)),
      });
    } catch (error) {
      throw context(`cannot reach ${this.url}`, error);
    }
    const session = response.headers.get(SESSION);
    if (session !== null) {
      this.session = session;
    }
    const status = response.status;
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      throw context("reading the answer", error);
    }
    if (status < 200 || status > 299) {
      throw new Error(`${this.url} answered ${statusText(status)}: ${text}`);
    }
    const replies = messages(text);
    for (const reply of replies) {
      const version = pointer(reply, "/result/protocolVersion");
      if (typeof version === "string") {
        this.protocol = headerValue(version);
        break;
      }
    }
    return replies;
  }
}

/// `serde_json::from_str::<Value>(text).ok()`.
function parsed(text: string): { value: unknown } | undefined {
  try {
    return { value: parseJson(text) };
  } catch {
    return undefined;
  }
}

/// The JSON-RPC messages in a JSON body or in the `data:` lines of an event stream.
export function messages(text: string): unknown[] {
  const whole = parsed(text.trim());
  if (whole !== undefined) {
    return Array.isArray(whole.value) ? whole.value : [whole.value];
  }
  const found: unknown[] = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) {
      continue;
    }
    const one = parsed(line.slice("data:".length).trim());
    if (one !== undefined) {
      found.push(one.value);
    }
  }
  return found;
}

/// A line without its `\n` or `\r\n`.
function strip(bytes: Uint8Array): Uint8Array {
  let end = bytes.length;
  if (bytes[end - 1] === 0x0a) {
    end--;
    if (bytes[end - 1] === 0x0d) {
      end--;
    }
  }
  return bytes.subarray(0, end);
}

/// Splits a byte stream into lines without `\n` or `\r\n`.
/// Includes the last line when it has no newline.
/// Invalid UTF-8 fails with the decoder's error.
export async function* readLines(input: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const decode = (bytes: Uint8Array): string => decoder.decode(bytes);
  let pending = new Uint8Array(0);
  for await (const chunk of input) {
    let buffer = new Uint8Array(pending.length + chunk.length);
    buffer.set(pending);
    buffer.set(chunk, pending.length);
    let newline = buffer.indexOf(0x0a);
    while (newline >= 0) {
      yield decode(strip(buffer.subarray(0, newline + 1)));
      buffer = buffer.subarray(newline + 1);
      newline = buffer.indexOf(0x0a);
    }
    pending = buffer.slice();
  }
  if (pending.length > 0) {
    yield decode(strip(pending));
  }
}

/// Writes `text` to stdout and waits until it is handed to the system.
function writeStdout(text: string): Promise<void> {
  return new Promise((done, fail) => {
    process.stdout.write(text, (error) => {
      if (error) {
        fail(context("writing stdout", new Error(displayError(error))));
      } else {
        done();
      }
    });
  });
}

/// The lines of `input`, each forwarded through `bridge`, the replies given to `write`.
export async function serve(
  bridge: { forward(message: unknown): Promise<unknown[]> },
  input: AsyncIterable<Uint8Array>,
  write: (text: string) => Promise<void>,
): Promise<void> {
  const reading = readLines(input);
  for (;;) {
    let next: IteratorResult<string>;
    try {
      next = await reading.next();
    } catch (error) {
      throw context("reading stdin", error);
    }
    if (next.done === true) {
      return;
    }
    const line = next.value;
    if (line.trim() === "") {
      continue;
    }
    let message: unknown;
    try {
      message = parseJson(line);
    } catch (error) {
      message = {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: error instanceof Error ? error.message : String(error) },
      };
    }
    const replies =
      has(message, "error") && has(message, "id") && get(message, "id") === null
        ? [message]
        : await bridge.forward(message);
    for (const reply of replies) {
      await write(`${jsonText(sortKeys(reply))}\n`);
    }
  }
}

export async function run(): Promise<void> {
  const bridge = new Bridge((await resolve()).profile);
  await serve(bridge, Bun.stdin.stream(), writeStdout);
}

/// Ready-to-paste MCP client configuration for the profile in use.
export function config(): string {
  const resolved = resolve();
  const profile = resolved.profile;
  const name = `omegastar-zero-${hostOf(profile.url).replace(/[:.]/g, "-")}`;
  const command = {
    mcpServers: {
      [name]: {
        command: "omzero",
        args: ["mcp"],
        env: { OMZ_PROFILE: resolved.name },
      },
    },
  };
  const http = {
    mcpServers: {
      [name]: {
        type: "http",
        url: `${profile.url.replace(/\/+$/, "")}/mcp`,
        headers: { Authorization: "Bearer ${OMZ_API_KEY}" },
      },
    },
  };
  const sections = [
    `Command server (any MCP client; the pinned certificate is handled by omzero):\n\n${jsonTextPretty(sortKeys(command))}\n`,
  ];
  if (profile.fingerprint === undefined) {
    sections.push(
      `HTTP server (clients that speak streamable HTTP; set OMZ_API_KEY to your key):\n\n${jsonTextPretty(sortKeys(http))}\n`,
    );
  }
  sections.push(
    `Claude Code:\n\n  claude mcp add ${name} --env OMZ_PROFILE=${resolved.name} -- omzero mcp\n`,
  );
  return sections.join("\n");
}
