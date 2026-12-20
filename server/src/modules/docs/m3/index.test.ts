import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import { AppState, Config, type OmzEnv, onError, setupAuthenticator } from "../../../core/index.ts";
import { spec } from "../index.ts";
import { openapi } from "../openapi.ts";
import { OPERATIONS, REPLACES_V1, replacesV1, routes } from "./index.ts";

const OPS = [
  "docs.comments_list",
  "docs.comment_create",
  "docs.comment_update",
  "docs.comment_delete",
  "docs.comment_resolve",
  "docs.comment_reopen",
  "docs.reaction_add",
  "docs.reaction_remove",
  "docs.page_watch",
  "docs.page_unwatch",
  "docs.space_watch",
  "docs.space_unwatch",
  "docs.access_request_create",
  "docs.access_request_withdraw",
  "docs.access_requests_list",
  "docs.access_request_grant",
  "docs.access_request_deny",
];

interface OperationDoc {
  operationId?: string;
  description?: string;
}

describe("m3", () => {
  test("every operation has its id and a description", () => {
    const paths = (openapi() as unknown as { paths: Record<string, Record<string, OperationDoc>> }).paths;
    const found: string[] = [];
    for (const [method, path] of [...OPERATIONS, ...REPLACES_V1]) {
      const op = paths[path]?.[method];
      expect(op, `${method} ${path}`).toBeDefined();
      expect((op?.description ?? "").length > 80, String(op?.operationId)).toBe(true);
      if (op?.operationId !== undefined) {
        found.push(op.operationId);
      }
    }
    expect(found.toSorted()).toEqual(OPS.toSorted());
  });

  test("the router serves every path", async () => {
    const state = AppState.new(Config.default(), [spec()], setupAuthenticator);
    // Handler errors render as responses, as the Rust `Result` handlers do.
    const router = new Hono<OmzEnv>().onError(onError);
    router.route("/", routes(state));
    router.route("/", replacesV1(state));
    const id = "01930000-0000-7000-8000-000000000001";
    const cases: [string, string][] = [
      ["GET", `/api/v1/docs/pages/${id}/comments`],
      ["POST", `/api/v1/docs/comments/${id}/resolve`],
      ["POST", `/api/v1/docs/comments/${id}/reopen`],
      ["PATCH", `/api/v1/docs/comments/${id}`],
      ["PUT", "/api/v1/docs/reactions"],
      ["PUT", `/api/v1/docs/pages/${id}/watch`],
      ["DELETE", "/api/v1/docs/spaces/ENG/watch"],
      ["POST", `/api/v1/docs/pages/${id}/access-requests`],
      ["DELETE", `/api/v1/docs/pages/${id}/access-requests`],
      ["GET", "/api/v1/docs/access-requests"],
      ["POST", `/api/v1/docs/access-requests/${id}/grant`],
      ["POST", `/api/v1/docs/access-requests/${id}/deny`],
    ];
    for (const [method, path] of cases) {
      const response = await router.request(path, { method });
      expect(response.status, `${method} ${path}`).not.toBe(404);
      expect(response.status, `${method} ${path}`).not.toBe(405);
    }
  });
});
