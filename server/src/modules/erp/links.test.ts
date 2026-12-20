import { describe, expect, test } from "bun:test";

import "./test-support.ts";

import { Actor, Rejection } from "../../core/index.ts";
import { fixedAuthenticator, moduleApp, testState } from "../../core/testing.ts";
import { spec } from "./index.ts";
import { checked, targetUrl } from "./links.ts";
import type { LinkWrite } from "./links.ts";
import { ErpError } from "./model.ts";

function body(kind: string, target: string): LinkWrite {
  return { kind, target, title: null };
}

function refused(kind: string, target: string): string {
  let error: unknown = null;
  try {
    checked(body(kind, target));
  } catch (caught) {
    error = caught;
  }
  if (!(error instanceof ErpError) || error.kind !== "Invalid") throw new Error(`accepted ${kind} ${target}`);
  return Object.keys(error.fields).join("");
}

describe("links", () => {
  test("targets open their app pages", () => {
    expect(targetUrl("doc", "0193b0c4-1f2e-7a3b-8c4d-9e0f1a2b3c4d")).toBe(
      "/docs/pages/0193b0c4-1f2e-7a3b-8c4d-9e0f1a2b3c4d",
    );
    expect(targetUrl("task", "T 1")).toBe("/tasks/T%201");
    expect(targetUrl("chat", "stream/procurement/topic/Calder supply")).toBe(
      "/chat/stream/procurement/topic/Calder%20supply",
    );
  });

  test("links need a known kind and a fitting target", () => {
    expect(checked(body(" doc ", "0193b0c4-1f2e-7a3b-8c4d-9e0f1a2b3c4d"))[0]).toBe("doc");
    expect(checked(body("chat", "/stream/p/topic/C/"))[1]).toBe("stream/p/topic/C");
    expect(checked(body("task", "T-1"))[1]).toBe("T-1");
    expect(refused("email", "x")).toBe("kind");
    expect(refused("chat", " / ")).toBe("target");
    expect(refused("doc", "not-a-page")).toBe("target");
    expect(refused("task", "a/b")).toBe("target");
  });

  // `links_delete` takes `Path<(String, String, Uuid)>`.
  // Axum rejects a malformed UUID before the handler and names the parameter.
  test("a link id that is not a uuid is refused as axum's path did", async () => {
    const state = testState([spec()], { authenticator: fixedAuthenticator(Actor.localRoot()) });
    const app = moduleApp(state);
    const response = await app.request("/api/v1/erp/purchase_order/PO-1/links/not-a-link", { method: "DELETE" });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(new Rejection(400, "").body().error.code);
  });
});
