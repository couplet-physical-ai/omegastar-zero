import { describe, expect, test } from "bun:test";

import "./test-support.ts";
// The module loads from its index, as the server loads it, since info.ts and parties.ts import each other.
import "./index.ts";

import { Actor } from "../../core/index.ts";
import type { OmzError } from "../../core/index.ts";
import { Context } from "./docs.ts";
import { can, comment, file, hit, mayDelete, notReady, ready, searchTypes } from "./info.ts";
import { ErpError } from "./model.ts";
import { engineDefault } from "./store.ts";

function actor(roles: string[]): Actor {
  return Actor.user({ id: "00000000-0000-0000-0000-000000000000", email: "ada@example.com", roles });
}

function ctx(): Context {
  return new Context({
    currency: "USD",
    desk: "https://erp.example.com",
    names: new Map([["ada@example.com", "Ada Lovelace"]]),
    submitters: new Map(),
  });
}

function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("nothing was thrown");
}

describe("info", () => {
  test("erp roles decide what the app offers", () => {
    expect(can(["Purchase User", "OMZ Reader"], "No").purchase).toBe(true);
    const clerk = can(["Accounts User"], "No");
    expect(clerk.accounts && !clerk.purchase && !clerk.approve && !clerk.admin).toBe(true);
    expect(can(["Accounts Manager"], "No").approve).toBe(true);
    expect(can(["Sales Manager"], "No").approve).toBe(true);
    expect(can(["System Manager"], "No").admin).toBe(true);
    expect(can([], "Yes").admin).toBe(true);
  });

  test("info says why the erp is not ready", () => {
    const engine = engineDefault();
    const absent = thrown(() => notReady(engine, actor(["erp:read"])));
    expect(absent instanceof ErpError && absent.kind === "Core").toBe(true);
    engine.phase = "installing";
    engine.step = "creating the books";
    const waiting = notReady(engine, actor(["erp:read"]));
    expect(waiting?.configured).toBe(false);
    expect(waiting?.status).toBe("installing");
    expect(waiting?.detail).toBe("creating the books");
    expect(waiting?.permissions).toEqual(["erp:read"]);
    engine.phase = "failed";
    engine.error = "boom";
    const failed = notReady(engine, actor(["admin"]));
    expect([failed?.status, failed?.detail]).toEqual(["error", "boom"]);
    expect(failed?.can.admin).toBe(true);
    engine.phase = "installed";
    const off = notReady(engine, actor(["erp:read"]));
    expect(off?.detail).toContain("turned the ERP off");
    engine.enabled = true;
    expect(notReady(engine, actor(["erp:read"]))).toBeNull();
  });

  test("ready info comes from the bridge", () => {
    const engine = { ...engineDefault(), url: "https://erp.example.com" };
    const found = {
      user: "ada@example.com",
      full_name: "Ada L",
      roles: ["Accounts User", "Purchase User", 4],
      company: "Example Works",
      currency: "USD",
      counts: { bills: 4 },
    };
    const info = ready(engine, actor(["erp:write", "erp:read"]), found, "ada@example.com", "Ada Lovelace");
    expect(info.configured).toBe(true);
    expect(info.status).toBe("ready");
    expect(info.company).toBe("Example Works");
    expect(info.desk_url).toBe("https://erp.example.com");
    expect(info.user?.name).toBe("Ada Lovelace");
    expect(info.roles).toEqual(["Accounts User", "Purchase User"]);
    expect(info.permissions).toEqual(["erp:read", "erp:write"]);
    expect(info.can.purchase && info.can.accounts && !info.can.approve).toBe(true);
    expect(info.counts).toEqual({ bills: 4 });
    const bare = ready(engine, actor(["erp:read"]), { full_name: "Ada L" }, "ada@example.com", null);
    expect(bare.user?.name).toBe("Ada L");
    expect(bare.currency).toBe("USD");
    expect(bare.counts).toBeUndefined();
    expect("counts" in JSON.parse(JSON.stringify(bare))).toBe(false);
  });

  test("searches cover the named types", () => {
    expect(searchTypes(null).length).toBe(7);
    expect(searchTypes(" bill, supplier ")).toEqual(["bill", "supplier"]);
    expect(thrown(() => searchTypes("bill,ledger"))).toBeInstanceOf(ErpError);
    const found = hit(ctx(), "bill", { name: "B1", supplier_name: "Mesa", status: "Unpaid" });
    expect(found.title).toBe("Mesa");
    expect(found.url).toBe("/erp/bills/B1");
    expect(found.desk_url).toBe("https://erp.example.com/app/purchase-invoice/B1");
    expect(hit(ctx(), "item", { name: "X" }).title).toBe("X");
  });

  test("only authors and admins delete comments", () => {
    const row = { name: "c1", comment_email: "Ada@Example.com" };
    expect(() => mayDelete(row, "ada@example.com", "Own")).not.toThrow();
    expect(() => mayDelete(row, "bo@example.com", "Any")).not.toThrow();
    const error = thrown(() => mayDelete(row, "bo@example.com", "Own"));
    if (!(error instanceof ErpError) || error.kind !== "Core" || error.error === null) {
      throw new Error("someone else deleted Ada's comment");
    }
    const core: OmzError = error.error;
    expect(core.status()).toBe(403);
    expect(core.body().error.code).toBe("forbidden");
    expect(() => mayDelete({ name: "c2" }, "bo@example.com", "Own")).toThrow();
  });

  test("comments and files read back", () => {
    const found = comment(ctx(), {
      name: "c1",
      content: "<p>ok</p>",
      comment_email: "ada@example.com",
      comment_by: "Ada",
      creation: "2026-12-16 09:30:00",
    });
    expect(found.author.name).toBe("Ada Lovelace");
    expect(found.created_at).toBe("2026-12-16T09:30:00Z");
    const stranger = comment(ctx(), { comment_email: "x@example.com", comment_by: "Xavier" });
    expect(stranger.author.name).toBe("Xavier");
    const attached = file(ctx(), {
      name: "f1",
      file_name: "quote.pdf",
      file_url: "/private/files/quote.pdf",
      file_size: 2048,
      is_private: 1,
      creation: "2026-12-16 09:30:00",
    });
    expect(attached.url).toBe("https://erp.example.com/private/files/quote.pdf");
    expect(attached.private).toBe(true);
    expect(attached.size).toBe(2048);
    const plain = file(new Context(), { file_url: "/files/a.png" });
    expect(plain.url).toBe("/files/a.png");
    expect(plain.private).toBe(false);
  });
});
