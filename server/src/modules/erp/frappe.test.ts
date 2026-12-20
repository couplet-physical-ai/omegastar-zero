import { describe, expect, test } from "bun:test";
import { type AddressInfo, createServer, type Socket } from "node:net";

import { OmzError } from "../../core/index.ts";
import { Frappe, failure, listCallArgs, message, stripTags } from "./frappe.ts";
import type { Json, ListCall } from "./frappe.ts";
import { ErpError } from "./model.ts";

/** The server error inside an ERP error. */
function core(error: ErpError): OmzError {
  if (error.kind !== "Core" || error.error === null) {
    throw new Error("not a core error");
  }
  return error.error;
}

/** The HTTP status of a core error, as `Error::status` answers it. */
function statusOf(error: OmzError): number {
  return error.status();
}

function invalidOf(error: ErpError): { code: string; message: string; fields: Record<string, string> } {
  if (error.kind !== "Invalid") {
    throw new Error("a validation error");
  }
  return { code: error.code, message: error.message, fields: error.fields };
}

function serverMessages(text: string): Json {
  const inner = JSON.stringify({ message: text });
  return { _server_messages: JSON.stringify([inner]) };
}

describe("frappe", () => {
  test("urls encode each segment", () => {
    const frappe = new Frappe("http://127.0.0.1:8580/", "k:s");
    const url = frappe.url(["api", "resource", "Purchase Order", "PO/1"]);
    expect(url).toBe("http://127.0.0.1:8580/api/resource/Purchase%20Order/PO%2F1");
    // Not in the Rust test: `^` and `%` are escaped as url 2.5.9's path segment set escapes them.
    expect(frappe.url(["api", "a^b%2F"])).toBe("http://127.0.0.1:8580/api/a%5Eb%252F");
    expect(Bun.inspect(frappe)).toContain("127.0.0.1:8580");
    expect(Bun.inspect(frappe)).not.toContain("k:s");
    expect(String(frappe)).not.toContain("k:s");
    expect(JSON.stringify(frappe)).not.toContain("k:s");
    expect(() => new Frappe("not a url", "k:s")).toThrow();
  });

  test("list calls send or filters only when set", () => {
    const call: ListCall = {
      doctype: "Supplier",
      fields: ["name"],
      filters: [["disabled", "=", 0]],
      orFilters: [],
      orderBy: "name asc",
      groupBy: "",
      start: 50,
      fetch: 51,
    };
    const args = listCallArgs(call);
    expect(args["doctype"]).toBe("Supplier");
    expect(args["limit_start"]).toBe(50);
    expect(args["limit_page_length"]).toBe(51);
    expect(args["filters"]).toEqual([["disabled", "=", 0]]);
    expect("or_filters" in args).toBe(false);
    expect("group_by" in args).toBe(false);
    call.orFilters = [["name", "like", "%a%"]];
    call.groupBy = "supplier";
    expect(listCallArgs(call)["or_filters"]).toEqual([["name", "like", "%a%"]]);
    expect(listCallArgs(call)["group_by"]).toBe("supplier");
  });

  test("messages come from server messages then the exception", () => {
    expect(message(serverMessages("Row <b>1</b>: rate   is wrong"))).toBe("Row 1: rate is wrong");
    const exception = { exception: "frappe.exceptions.ValidationError: Bad <i>thing</i>" };
    expect(message(exception)).toBe("Bad thing");
    expect(message({ exception: "plain" })).toBe("plain");
    expect(message(null)).toBe("");
    const empty = serverMessages("");
    expect(message(empty)).toBe("");
    const notice = {
      message: "Newly created user ada@example.com has no roles enabled.",
      indicator: "orange",
    };
    const error = { message: "Bad <b>rate</b>", indicator: "red" };
    const both = {
      _server_messages: JSON.stringify([JSON.stringify(notice), JSON.stringify(error)]),
      exception: "frappe.exceptions.DuplicateEntryError: User ada@example.com exists",
    };
    expect(message(both)).toBe("Bad rate");
    const onlyNotice = {
      _server_messages: JSON.stringify([JSON.stringify(notice)]),
      exception: "frappe.exceptions.DuplicateEntryError: User ada@example.com exists",
    };
    expect(message(onlyNotice)).toBe("User ada@example.com exists");
    expect(stripTags("a > b")).toBe("a > b");
    // `from_str::<Vec<String>>`: one entry that is no string (a float, a big integer) drops them all.
    const fallback = "frappe.exceptions.ValidationError: Fallback";
    for (const list of [`[${JSON.stringify(JSON.stringify(error))}, 1.0]`, "[12345678901234567890]", "null"]) {
      expect(message({ _server_messages: list, exception: fallback })).toBe("Fallback");
    }
    // `from_str::<Value>` of an entry refuses a lone surrogate, which `JSON.parse` took; the entry is skipped.
    const lone = { _server_messages: JSON.stringify(['{"message": "\\ud800 bad"}']), exception: fallback };
    expect(message(lone)).toBe("Fallback");
  });

  test("statuses map onto server errors", () => {
    const body = serverMessages("Not permitted");
    const forbidden = core(failure(403, body));
    expect(statusOf(forbidden)).toBe(403);
    expect(forbidden.message).toBe("Not permitted");
    expect(forbidden.kind).toBe("domain");
    expect(forbidden.code).toBe("forbidden");
    const refused = core(failure(401, null));
    expect(statusOf(refused)).toBe(403);
    expect(refused.kind).toBe("domain");
    expect(refused.code).toBe("erp_key_refused");
    expect(core(failure(404, null)).kind).toBe("not_found");
    const conflict = core(failure(409, null));
    expect(conflict.message).toBe("the record changed meanwhile");
    const broken = core(failure(500, null));
    expect(statusOf(broken)).toBe(502);
    expect(broken.message).toBe("the ERP failed");
    expect(broken.kind).toBe("domain");
    expect(broken.code).toBe("upstream_error");
  });

  test("validation and conflicts map onto server errors", () => {
    const body = serverMessages("Not permitted");
    const bare = core(failure(403, null));
    expect(bare.message).toBe("your ERP role does not allow this");
    for (const status of [400, 417, 422]) {
      const found = invalidOf(failure(status, body));
      expect(found.code).toBe("erp_invalid");
      expect(found.message).toBe("Not permitted");
      expect(Object.keys(found.fields).length).toBe(0);
    }
    expect(invalidOf(failure(417, null)).message).toBe("the ERP rejected the request");
    const stale = core(failure(417, { exc_type: "TimestampMismatchError" }));
    expect(stale.kind).toBe("conflict");
    expect(stale.code).toBe("erp_conflict");
    const duplicate = core(failure(409, { exc_type: "DuplicateEntryError" }));
    expect(duplicate.kind).toBe("conflict");
    expect(duplicate.code).toBe("already_exists");
    const unique = core(failure(417, { exc_type: "UniqueValidationError" }));
    expect(unique.kind).toBe("conflict");
    expect(unique.code).toBe("already_exists");
  });

  test("records in use are conflicts", () => {
    const linked = {
      exc_type: "LinkExistsError",
      exception:
        "frappe.exceptions.LinkExistsError: Cannot delete or cancel because Supplier Calder is linked with Purchase Order PO-1",
    };
    const refused = core(failure(417, linked));
    expect(statusOf(refused)).toBe(409);
    expect(refused.kind).toBe("conflict");
    expect(refused.code).toBe("erp_linked");
    expect(refused.message).toBe(
      "Cannot delete or cancel because Supplier Calder is linked with Purchase Order PO-1",
    );
  });

  test("missing fields are named", () => {
    const body = {
      exc_type: "MandatoryError",
      exception: "frappe.exceptions.MandatoryError: [Purchase Order, new-1]: schedule_date, supplier",
    };
    const found = invalidOf(failure(417, body));
    expect(found.code).toBe("erp_invalid");
    expect(found.fields["required_by"]).toBe("is required");
    expect(found.fields["supplier"]).toBe("is required");
    expect(Object.keys(found.fields).length).toBe(2);
    const odd = { exc_type: "MandatoryError", exception: "MandatoryError: no list" };
    expect(Object.keys(invalidOf(failure(417, odd)).fields).length).toBe(0);
    const junk = { exc_type: "MandatoryError", exception: "x]: a b, " };
    expect(Object.keys(invalidOf(failure(417, junk)).fields).length).toBe(0);
  });

  // The ERP reads the method path, API token, JSON request and response, and body.
  // Header order and HTTP-generated headers such as `connection` and `user-agent` are not part of the call.
  test("calls carry the token and a JSON body", async () => {
    const heads: string[] = [];
    const bodies: string[] = [];
    const sockets = new Set<Socket>();
    const erp = createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => {});
      let buffer = "";
      socket.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("latin1");
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        const length = Number(/\r\ncontent-length: (\d+)/i.exec(buffer.slice(0, end))?.[1] ?? 0);
        if (buffer.length < end + 4 + length) return;
        heads.push(buffer.slice(0, end));
        bodies.push(buffer.slice(end + 4, end + 4 + length));
        buffer = "";
        const answer = `{"message":{"name":"ACC-1","rate":1.0}}`;
        socket.write(`HTTP/1.1 200 OK\r\ncontent-length: ${answer.length}\r\n\r\n${answer}`);
      });
    });
    await new Promise<void>((resolve) => erp.listen(0, "127.0.0.1", resolve));
    const port = (erp.address() as AddressInfo).port;
    try {
      const frappe = new Frappe(`http://127.0.0.1:${port}`, "k:s");
      const found = await frappe.call("frappe.client.get_value", { fieldname: "name", doctype: "Account" });
      expect(found).toEqual({ name: "ACC-1", rate: expect.anything() });
      expect(bodies).toEqual([`{"doctype":"Account","fieldname":"name"}`]);
      expect(heads.length).toBe(1);
      const [line, ...lines] = (heads[0] ?? "").split("\r\n");
      const headers = new Map(
        lines.map((header) => {
          const colon = header.indexOf(":");
          return [header.slice(0, colon).trim().toLowerCase(), header.slice(colon + 1).trim()] as const;
        }),
      );
      expect(line).toBe("POST /api/method/frappe.client.get_value HTTP/1.1");
      expect(headers.get("authorization")).toBe("token k:s");
      expect(headers.get("accept")).toBe("application/json");
      expect(headers.get("content-type")).toBe("application/json");
      expect(headers.get("content-length")).toBe(String(bodies[0]?.length));
    } finally {
      erp.close();
      for (const socket of sockets) socket.destroy();
    }
  });

  test("an ERP that does not answer is not ready", async () => {
    const erp = createServer();
    await new Promise<void>((resolve) => erp.listen(0, "127.0.0.1", resolve));
    const port = (erp.address() as AddressInfo).port;
    await new Promise<void>((resolve) => erp.close(() => resolve()));
    const failed = await new Frappe(`http://127.0.0.1:${port}`, "k:s").get("Account", "ACC-1").then(
      () => null,
      (error: unknown) => error,
    );
    expect(failed).toBeInstanceOf(ErpError);
    const error = core(failed as ErpError);
    expect([statusOf(error), error.body().error.code, error.body().error.message]).toEqual([
      503,
      "not_ready",
      "the ERP does not answer",
    ]);
  });
});
