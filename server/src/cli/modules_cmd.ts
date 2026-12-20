// `omzero modules`: install, list, update, switch and remove service modules.

import { readFileSync, statSync } from "node:fs";

import type { ApiRequest } from "../modules/mcp/index.ts";
import { Client, request, usage } from "./client.ts";
import { withContext, withContextAsync } from "./errors.ts";
import { parseJson } from "./json.ts";
import { type Output, render } from "./render.ts";

export type ModulesCommand =
  /** List the service modules with their status */
  | { kind: "List" }
  /** Show one service module */
  | { kind: "Get"; id: string }
  /** Install a service module from an omz-module.json file, a manifest URL, an image reference
   * or the id of an add-on that `omzero services catalog` lists, such as procure */
  | { kind: "Install"; source: string }
  /** Redeploy a service module; give a new manifest file, URL or image, or read its source again */
  | { kind: "Update"; id: string; source?: string }
  /** Turn a service module on: its process, routes, operations and UI */
  | { kind: "Enable"; id: string }
  /** Turn a service module off; its data stays */
  | { kind: "Disable"; id: string }
  /** Set a declared secret, such as an existing encryption key, and restart the module with it.
   * The value comes from --value or standard input */
  | { kind: "Secret"; id: string; name: string; value?: string }
  /** Remove a service module; --purge also drops its database schema, role and secrets */
  | { kind: "Remove"; id: string; purge: boolean }
  /** Print the last lines a service module wrote */
  | { kind: "Logs"; id: string; /** 200 by default. */ lines: number };

const SERVICES = "/api/v1/services";

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** `Path::extension`: what follows the last `.` of the file name, unless the name starts with its only dot. */
function extension(path: string): string | undefined {
  const name = path.split("/").filter((part) => part !== "" && part !== ".").at(-1);
  if (name === undefined || name === "..") {
    return undefined;
  }
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? undefined : name.slice(dot + 1);
}

function readText(path: string): string {
  const bytes = readFileSync(path);
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/** The install or update body: a local manifest file is sent as `manifest`, anything else as `source`. */
export function sourceBody(source: string): Record<string, unknown> {
  if (isFile(source)) {
    const contents = withContext(`reading ${source}`, () => readText(source));
    let manifest: unknown;
    try {
      manifest = parseJson(contents);
    } catch (error) {
      throw usage(`${source} is not JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    return { manifest };
  }
  const ext = extension(source);
  const jsonName = ext !== undefined && ext.replace(/[A-Z]/g, (c) => c.toLowerCase()) === "json";
  if (jsonName && !source.includes("://")) {
    throw usage(`no such file: ${source}`);
  }
  return { source };
}

function nameLike(name: string): boolean {
  return (
    name !== "" &&
    [...name].every(
      (c) => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || (c >= "0" && c <= "9") || c === "_",
    )
  );
}

/** `/api/v1/services/<id>`; module ids are lowercase letters, digits and `_`. */
export function one(id: string): string {
  if (!nameLike(id)) {
    throw usage(`${JSON.stringify(id)} is not a module id`);
  }
  return `${SERVICES}/${id}`;
}

/** The request a command sends. */
export function toRequest(command: ModulesCommand): ApiRequest {
  switch (command.kind) {
    case "List":
      return request("GET", SERVICES, undefined);
    case "Get":
      return request("GET", one(command.id), undefined);
    case "Install":
      return request("POST", SERVICES, sourceBody(command.source));
    case "Update": {
      const body = command.source === undefined ? undefined : sourceBody(command.source);
      return request("PUT", one(command.id), body ?? {});
    }
    case "Enable":
      return request("PATCH", one(command.id), { enabled: true });
    case "Disable":
      return request("PATCH", one(command.id), { enabled: false });
    case "Remove": {
      const query = command.purge ? "?purge=true" : "";
      return request("DELETE", `${one(command.id)}${query}`, undefined);
    }
    case "Secret": {
      const { id, name, value } = command;
      if (value === undefined) {
        throw usage("give the secret with --value or on standard input");
      }
      if (!nameLike(name)) {
        throw usage(`${JSON.stringify(name)} is not a secret name`);
      }
      return request("PUT", `${one(id)}/secrets/${name}`, {
        value: value.replace(/[\n\r]+$/, ""),
      });
    }
    case "Logs":
      return request("GET", `${one(command.id)}/logs?lines=${command.lines}`, undefined);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function get(value: unknown, key: string): unknown {
  return isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

function text(value: unknown, key: string): string {
  const found = get(value, key);
  return typeof found === "string" ? found : "";
}

/** Rust `{:width}` on a string: pads with spaces to `width` chars. */
function pad(value: string, width: number): string {
  const chars = [...value].length;
  return chars >= width ? value : value + " ".repeat(width - chars);
}

/** Shows a module as `id  version  status  enabled` lines in human output. */
export function summary(answer: unknown): string | undefined {
  const line = (m: unknown) => {
    const on = get(m, "enabled") === true;
    return `${pad(text(m, "id"), 20)} ${pad(text(m, "version"), 12)} ${pad(text(m, "status"), 10)} ${on ? "on" : "off"}`;
  };
  const items = get(answer, "items");
  if (Array.isArray(items)) {
    const lines = items.map(line);
    return lines.length === 0 ? "no service modules" : lines.join("\n");
  }
  if (get(answer, "id") === undefined) {
    return undefined;
  }
  const lines = [line(answer)];
  const detail = text(answer, "detail");
  if (detail !== "") {
    lines.push(detail);
  }
  const found = get(answer, "operations");
  const ops = Array.isArray(found) ? found.filter((op): op is string => typeof op === "string") : [];
  if (ops.length > 0) {
    lines.push(`operations: ${ops.join(", ")}`);
  }
  return lines.join("\n");
}

/**
 * What a removal says on standard error after `removed <id>` (standard output stays as v0.2.5 printed it):
 * a removal without purge names the command that deletes the data it keeps.
 */
export function keptHint(id: string, purge: boolean): string | undefined {
  if (purge) return undefined;
  return `its data, secrets and permissions stay; omzero modules remove ${id} --purge deletes them`;
}

/** Reads all of standard input as UTF-8, like `io::stdin().read_to_string`. */
async function readStdin(): Promise<string> {
  const bytes = await Bun.stdin.arrayBuffer();
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/** Reads the secret's value from standard input when `--value` was not given and input is piped in. */
export async function withStdinValue(command: ModulesCommand): Promise<ModulesCommand> {
  if (command.kind === "Secret" && command.value === undefined && process.stdin.isTTY !== true) {
    const value = await withContextAsync("reading the secret from standard input", readStdin);
    return { kind: "Secret", id: command.id, name: command.name, value };
  }
  return command;
}

export async function run(given: ModulesCommand, output: Output): Promise<void> {
  const command = await withStdinValue(given);
  const client = await Client.loadFromEnv();
  const answer = await client.send(toRequest(command), "Best");
  let printed: string;
  if (output === "Json") {
    printed = render(answer, output);
  } else if (command.kind === "Logs") {
    printed = text(answer, "text");
  } else if (command.kind === "Remove") {
    printed = `removed ${command.id}`;
    const hint = keptHint(command.id, command.purge);
    if (hint !== undefined) process.stderr.write(`${hint}\n`);
  } else {
    printed = summary(answer) ?? render(answer, output);
  }
  if (printed !== "") {
    process.stdout.write(`${printed}\n`);
  }
}
