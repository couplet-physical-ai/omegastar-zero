// Numbers read out of JSON the ERP sent: `parseJson` keeps an integral float such as `1.0` as an `F64`, as
// serde_json kept it an `f64`. Every reader takes it as Rust's `Value` accessors did, and values passed on as they
// came keep serde's text.

import { describe, expect, test } from "bun:test";

import "./test-support.ts";

import { Actor, jsonText, parseJson } from "../../core/index.ts";
import { draft } from "./api.ts";
import { approval } from "./approvals.ts";
import { Context, item, itemPrice, purchaseOrder, quantity, supplier } from "./docs.ts";
import type { Json } from "./frappe.ts";
import { hookFrom, notice } from "./hooks.ts";
import { file, ready } from "./info.ts";
import { flag, moneyOf, number, pagingPage, pagingStart, state, text } from "./model.ts";
import { result } from "./reports.ts";
import type { Engine } from "./store.ts";

function json(source: string): Json {
  return parseJson(source) as Json;
}

function ctx(): Context {
  return new Context({ currency: "USD", desk: "https://erp.example.com" });
}

const cursor = (source: string) => Buffer.from(source).toString("base64url");

describe("numbers from the ERP", () => {
  test("the shared readers take 1.0 as Value's accessors do", () => {
    const doc = json('{"a": 1.0, "b": 2.5, "c": 1, "d": 12345678901234567890}');
    expect(text(doc, "a")).toBe("1.0");
    expect(text(doc, "b")).toBe("2.5");
    expect(text(doc, "c")).toBe("1");
    expect(text(doc, "d")).toBe("12345678901234567890");
    expect(moneyOf(json("1250.0"), "USD")).toEqual({ amount: "1250.00", currency: "USD" });
    expect(number(doc, "a")).toBe("1");
    // `as_i64` of a float is None.
    expect(flag(doc, "a")).toBe(false);
    expect(flag(doc, "c")).toBe(true);
    expect(state(json("1.0"))).toBe("draft");
    expect(state(json("1"))).toBe("submitted");
  });

  test("a cursor with a float offset is not the server's", () => {
    const floated = Buffer.from('{"o":50.0}').toString("base64url");
    expect(() => pagingStart({ limit: null, cursor: floated })).toThrow();
    const good = Buffer.from('{"o":50}').toString("base64url");
    expect(pagingStart({ limit: null, cursor: good })).toBe(50n);
  });

  test("a cursor reads as serde reads `Offset { o: u64 }`", () => {
    // Past 2^53 the offset keeps every digit, and the next page's cursor carries it on.
    const big = cursor('{"o":9007199254740993}');
    expect(pagingStart({ limit: 1, cursor: big })).toBe(9007199254740993n);
    const next = pagingPage({ limit: 1, cursor: big }, 9007199254740993n, [1, 2]).next_cursor;
    expect(Buffer.from(next ?? "", "base64url").toString()).toBe('{"o":9007199254740994}');
    // At u64::MAX the next offset saturates.
    const last = pagingPage({ limit: 1, cursor: null }, 18446744073709551615n, [1, 2]).next_cursor;
    expect(Buffer.from(last ?? "", "base64url").toString()).toBe('{"o":18446744073709551615}');
    // Past u64, negative, null, missing, a duplicate `o` or trailing text: not the server's.
    for (const bad of [
      '{"o":18446744073709551616}',
      '{"o":-1}',
      '{"o":null}',
      "{}",
      '{"o":1,"o":2}',
      '{"o":1} x',
    ]) {
      expect(() => pagingStart({ limit: null, cursor: cursor(bad) })).toThrow("the cursor was not made by the server");
    }
    // Other keys are ignored, as the struct has no `deny_unknown_fields`.
    expect(pagingStart({ limit: null, cursor: cursor('{"o":3,"x":1}') })).toBe(3n);
  });

  test("documents read 1.0 quantities, prices and totals", () => {
    const row = json('{"qty": 1.0, "received_qty": 0.0, "standard_rate": 1890.0, "valuation_rate": 0.0}');
    expect(quantity(row, "qty")).toBe(1);
    expect(jsonText(quantity(row, "received_qty"))).toBe("0");
    expect(itemPrice(row)).toBe(1890);
    const order = json(
      '{"name": "PO-1", "docstatus": 1, "supplier": "Calder", "grand_total": 4350.0, "currency": "USD",' +
        ' "per_received": 50.0, "per_billed": 0.0, "items": [{"item_code": "A", "qty": 2.0, "rate": 1.0, "amount": 2.0}]}',
    );
    const found = purchaseOrder(ctx(), order);
    expect(found.total.amount).toBe("4350.00");
    expect(found.state).toBe("submitted");
    expect(jsonText({ r: found.received_percent, b: found.billed_percent })).toBe('{"r":50,"b":0}');
    expect(found.lines?.[0]?.qty).toBe(2);
    expect(found.lines?.[0]?.rate.amount).toBe("1.00");
    const priced = item(ctx(), json('{"name": "MEDIA", "standard_rate": 0.0, "valuation_rate": 12.0, "disabled": 0}'));
    expect(priced.rate.amount).toBe("12.00");
    const party = supplier(ctx(), json('{"name": "Calder", "disabled": 1.0}'), json("10.0"));
    expect(party.outstanding.amount).toBe("10.00");
    expect(party.disabled).toBe(false);
  });

  test("the draft check reads docstatus 1.0 as Rust did", () => {
    // `as_i64` of 1.0 is None, which reads as a draft.
    expect(() => draft("bill", json('{"name": "B-1", "docstatus": 1.0}'))).not.toThrow();
    expect(() => draft("bill", json('{"name": "B-1", "docstatus": 1}'))).toThrow();
  });

  test("approvals show a 1.0 total", () => {
    const found = approval(ctx(), json('{"doctype": "Purchase Invoice", "name": "B-1", "total": 1.0, "owner": "a@b"}'));
    expect(found.total.amount).toBe("1.00");
  });

  test("webhooks take a 1.0 total and refuse a number where a string belongs", () => {
    const hook = hookFrom(
      json(
        '{"event": "erp.bill.submitted", "doctype": "Purchase Invoice", "name": "B-1", "owner": "ada@example.com",' +
          ' "modified_by": "bob@example.com", "party": "Mesa", "total": 4350.0, "currency": "USD"}',
      ),
    );
    expect(notice(hook, "Bob")?.body).toBe("Mesa, 4350.00 USD");
    expect(jsonText(hook.total)).toBe("4350.0");
    expect(() => hookFrom(json('{"event": 1.0, "doctype": "x", "name": "y"}'))).toThrow();
    expect(() => hookFrom(json('{"event": 1, "doctype": "x", "name": "y"}'))).toThrow();
    expect(() => hookFrom(json('{"event": 2.5, "doctype": "x", "name": "y"}'))).toThrow();
  });

  test("info keeps the counts as they came and reads file sizes as u64", () => {
    const engine: Engine = {
      phase: "installed",
      enabled: true,
      step: null,
      error: null,
      company: null,
      url: null,
      upstream: null,
      image: null,
      installed_at: null,
      secrets: null,
    };
    const actor = Actor.user({ id: "00000000-0000-0000-0000-000000000001", email: "ada@example.com", roles: [] });
    const found = ready(engine, actor, json('{"counts": {"bill": 3, "rate": 1.0}, "roles": []}'), "ada@example.com", null);
    expect(jsonText(found.counts)).toBe('{"bill":3,"rate":1.0}');
    const sized = file(ctx(), json('{"name": "F", "file_url": "/files/a", "file_size": 1024.0, "is_private": 1.0}'));
    expect(sized.size).toBe(0);
    expect(sized.private).toBe(false);
    const whole = file(ctx(), json('{"name": "F", "file_url": "/files/a", "file_size": 1024, "is_private": 1}'));
    expect(whole.size).toBe(1024);
    expect(whole.private).toBe(true);
  });

  test("report cells keep serde's text and money reads 1.0", () => {
    const answer = json(
      '{"columns": [{"label": "Amount", "fieldname": "amount", "fieldtype": "Currency"},' +
        ' {"label": "Qty", "fieldname": "qty", "fieldtype": "Float"}],' +
        ' "result": [{"amount": 1.0, "qty": 1.0, "indent": 0.0}, [2.5, 3]]}',
    );
    const found = result("Accounts Payable", answer, "USD");
    expect(jsonText(found.rows)).toBe('[{"amount":"1.00","indent":0.0,"qty":1.0},{"amount":"2.50","qty":3}]');
    expect(jsonText(found.totals)).toBe('{"amount":"3.50"}');
  });
});
