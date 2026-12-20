//! Every People route is agent-operable: it has an operation id, which gives it an MCP tool on `/mcp`
//! and a command in `omzero`, and every operation id is served by the router.

import { describe, expect, test } from "bun:test";

import { Actor, newId } from "../../core/index.ts";
import { withoutAdditions } from "../../core/openapi-testing.ts";
import { fixedAuthenticator, testState } from "../../core/testing.ts";
import { router as serverRouter } from "../../server/router.ts";
import { spec } from "./index.ts";

const METHODS = ["get", "put", "post", "delete", "patch"] as const;

/// The invite and email operations of v0.2.2 and the delete of v0.2.3, with the command that runs each.
const ADDED: readonly (readonly [string, string, string, string])[] = [
  ["POST", "/api/v1/people/{id}/invite", "people.invite", "omzero people invite <id>"],
  ["DELETE", "/api/v1/people/{id}/invite", "people.invite_revoke", "omzero people invite revoke <id>"],
  ["POST", "/api/v1/people/invites/open", "people.invite_open", "omzero people invite open"],
  ["POST", "/api/v1/people/invites/accept", "people.invite_accept", "omzero people invite accept"],
  ["GET", "/api/v1/people/{id}/emails", "people.emails", "omzero people emails <id>"],
  ["POST", "/api/v1/people/{id}/emails", "people.email_add", "omzero people email add <id>"],
  [
    "DELETE",
    "/api/v1/people/{id}/emails/{email}",
    "people.email_remove",
    "omzero people email remove <id> <email>",
  ],
  [
    "POST",
    "/api/v1/people/{id}/emails/{email}/primary",
    "people.email_primary",
    "omzero people email primary <id> <email>",
  ],
  ["DELETE", "/api/v1/people/{id}", "people.delete", "omzero people delete <id>"],
];

type Operation = [method: string, path: string, id: string];

function operations(): Operation[] {
  const doc = JSON.parse(JSON.stringify(spec().openapi())) as {
    paths: Record<string, Record<string, { operationId?: unknown } | undefined>>;
  };
  const found: Operation[] = [];
  for (const [path, item] of Object.entries(doc.paths)) {
    for (const method of METHODS) {
      const id = item[method]?.operationId;
      if (typeof id === "string") found.push([method.toUpperCase(), path, id]);
    }
  }
  return found;
}

function normalize(text: string): string {
  return text.replace(/[_-]/g, ".").toLowerCase();
}

/// The operation `omzero` runs for `words`: the longest leading run that names an operation id.
function find(ids: readonly string[], words: readonly string[]): string | undefined {
  for (let n = words.length; n >= 1; n -= 1) {
    const name = normalize(words.slice(0, n).join("."));
    const id = ids.find((candidate) => normalize(candidate) === name);
    if (id !== undefined) return id;
  }
  return undefined;
}

function filled(path: string): string {
  return path
    .replace("{id}", "00000000-0000-7000-8000-000000000000")
    .replace("{team_id}", "00000000-0000-7000-8000-000000000001")
    .replace("{person_id}", "00000000-0000-7000-8000-000000000002")
    .replace("{email}", "lin@example.com");
}

describe("coverage_tests", () => {
  test("invites_and_emails_are_operations_with_commands", () => {
    const ops = operations();
    const ids = ops.map(([, , id]) => id);
    for (const [method, path, id, command] of ADDED) {
      expect(
        ops.some(([m, p, i]) => m === method && p === path && i === id),
        `${method} ${path} is not ${id}`,
      ).toBe(true);
      const words = command.split(/\s+/).filter((word) => word !== "").slice(1);
      expect(find(ids, words), command).toBe(id);
    }
  });

  test("the_router_serves_every_operation_and_nothing_undocumented", async () => {
    // Axum's router returns 405 when a known path receives another method.
    // Here the server router handles the request through module routes, which match the path first.
    const admin = Actor.user({ id: newId(), email: "admin@example.com", roles: ["admin"] });
    const router = serverRouter(testState([spec()], { authenticator: fixedAuthenticator(admin) }));
    const ops = operations();
    const documented = new Set(ops.map(([m, p]) => `${m} ${p}`));
    const paths = [...new Set(ops.map(([, p]) => p))].toSorted();
    for (const path of paths) {
      for (const lower of METHODS) {
        const method = lower.toUpperCase();
        const response = await router.request(filled(path), { method });
        const body = await response.arrayBuffer();
        const served = !(response.status === 404 || response.status === 405) || body.byteLength > 0;
        const named = documented.has(`${method} ${path}`);
        expect(served, `${method} ${path}: served ${served}, documented ${named}`).toBe(named);
      }
    }
  });

  test("openapi_matches_the_golden_document", async () => {
    const golden: unknown = await Bun.file(
      new URL("../../../../tests/parity/golden/openapi-people.json", import.meta.url),
    ).json();
    // v0.3.0 adds `receiver` to people.delete, named in ADDED_SINCE_V025; the rest is v0.2.5's.
    const doc = JSON.parse(JSON.stringify(withoutAdditions(spec().openapi(), "people"))) as { info: { version: string } };
    doc.info.version = "<version>";
    expect(doc).toEqual(golden as typeof doc);
  });
});
