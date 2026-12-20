// Suppliers, customers and items.

import { Hono } from "hono";
import type { Context as HonoContext } from "hono";
import { z } from "zod";

import { actorOf, jsonBody, pathParam, queryParams } from "../../core/index.ts";
import type { Actor, AppState, OmzEnv } from "../../core/index.ts";
import * as api from "./api.ts";
import { Query as Filters } from "./api.ts";
import * as docs from "./docs.ts";
import { kindDoctype } from "./docs.ts";
import type { Customer, Item, Kind, Supplier } from "./docs.ts";
import { READ, WRITE } from "./index.ts";
import { stringQuery, u32Query } from "./info.ts";
import type { Json } from "./frappe.ts";
import { withSession } from "./keys.ts";
import type { Session } from "./keys.ts";
import { ErpError, text } from "./model.ts";
import type { Items, Paging } from "./model.ts";
import * as writes from "./writes.ts";
import { CustomerWriteSchema, ItemWriteSchema, SupplierWriteSchema } from "./writes.ts";

const SUPPLIER_FIELDS: readonly string[] = [
  "name",
  "supplier_name",
  "supplier_group",
  "country",
  "tax_id",
  "email_id",
  "mobile_no",
  "default_currency",
  "disabled",
  "modified",
];
const CUSTOMER_FIELDS: readonly string[] = [
  "name",
  "customer_name",
  "customer_group",
  "email_id",
  "default_currency",
  "disabled",
  "modified",
];
const ITEM_FIELDS: readonly string[] = [
  "name",
  "item_name",
  "item_group",
  "stock_uom",
  "description",
  "is_stock_item",
  "standard_rate",
  "valuation_rate",
  "last_purchase_rate",
  "disabled",
  "modified",
];

/** The query of the supplier and item lists. */
export const GroupQuerySchema = z.object({
  q: stringQuery.describe("Matches the id and the name."),
  group: stringQuery.describe("Only this group."),
  limit: u32Query.describe("At most 200; 50 when absent."),
  cursor: stringQuery.describe("`next_cursor` of the previous page."),
});

/** The query of the customer list. */
export const CustomerQuerySchema = z.object({
  q: stringQuery.describe("Matches the id and the name."),
  limit: u32Query.describe("At most 200; 50 when absent."),
  cursor: stringQuery.describe("`next_cursor` of the previous page."),
});

function groupQueryOf(c: HonoContext<OmzEnv>): GroupQuery {
  return queryParams(c, GroupQuerySchema);
}

function pathId(c: HonoContext<OmzEnv>): string {
  return pathParam(c, "id");
}

function noContent(c: HonoContext<OmzEnv>): Response {
  return c.body(null, 204);
}

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();

  app.get("/api/v1/erp/suppliers", async (c) => {
    const actor = actorOf(c);
    return c.json(await suppliersList(state, actor, groupQueryOf(c)));
  });
  app.post("/api/v1/erp/suppliers", async (c) => {
    const actor = actorOf(c);
    const body = await jsonBody(c, SupplierWriteSchema);
    return c.json(await suppliersCreate(state, actor, body));
  });
  app.get("/api/v1/erp/suppliers/:id", async (c) => {
    const actor = actorOf(c);
    return c.json(await suppliersGet(state, actor, pathId(c)));
  });
  app.patch("/api/v1/erp/suppliers/:id", async (c) => {
    const actor = actorOf(c);
    const id = pathId(c);
    const body = await jsonBody(c, SupplierWriteSchema);
    return c.json(await suppliersUpdate(state, actor, id, body));
  });
  app.delete("/api/v1/erp/suppliers/:id", async (c) => {
    const actor = actorOf(c);
    await remove(state, actor, "supplier", pathId(c));
    return noContent(c);
  });

  app.get("/api/v1/erp/customers", async (c) => {
    const actor = actorOf(c);
    const query: CustomerQuery = queryParams(c, CustomerQuerySchema);
    return c.json(await customersList(state, actor, query));
  });
  app.post("/api/v1/erp/customers", async (c) => {
    const actor = actorOf(c);
    const body = await jsonBody(c, CustomerWriteSchema);
    return c.json(await customersCreate(state, actor, body));
  });
  app.get("/api/v1/erp/customers/:id", async (c) => {
    const actor = actorOf(c);
    return c.json(await customersGet(state, actor, pathId(c)));
  });
  app.patch("/api/v1/erp/customers/:id", async (c) => {
    const actor = actorOf(c);
    const id = pathId(c);
    const body = await jsonBody(c, CustomerWriteSchema);
    return c.json(await customersUpdate(state, actor, id, body));
  });
  app.delete("/api/v1/erp/customers/:id", async (c) => {
    const actor = actorOf(c);
    await remove(state, actor, "customer", pathId(c));
    return noContent(c);
  });

  app.get("/api/v1/erp/items", async (c) => {
    const actor = actorOf(c);
    return c.json(await itemsList(state, actor, groupQueryOf(c)));
  });
  app.post("/api/v1/erp/items", async (c) => {
    const actor = actorOf(c);
    const body = await jsonBody(c, ItemWriteSchema);
    return c.json(await itemsCreate(state, actor, body));
  });
  app.get("/api/v1/erp/items/:id", async (c) => {
    const actor = actorOf(c);
    return c.json(await itemsGet(state, actor, pathId(c)));
  });
  app.patch("/api/v1/erp/items/:id", async (c) => {
    const actor = actorOf(c);
    const id = pathId(c);
    const body = await jsonBody(c, ItemWriteSchema);
    return c.json(await itemsUpdate(state, actor, id, body));
  });
  app.delete("/api/v1/erp/items/:id", async (c) => {
    const actor = actorOf(c);
    await remove(state, actor, "item", pathId(c));
    return noContent(c);
  });
  return app;
}

/** A list of suppliers or items. */
/**
 * A list of suppliers or items. `q`: matches the id and the name. `group`: only this group. `limit`: at most 200;
 * 50 when absent. `cursor`: `next_cursor` of the previous page. Every field an `Option`.
 */
export type GroupQuery = z.output<typeof GroupQuerySchema>;

export function groupQueryPaging(query: GroupQuery): Paging {
  return { limit: query.limit, cursor: query.cursor };
}

export function groupQueryFilters(query: GroupQuery, name: string, group: string): Filters {
  const filters = new Filters();
  filters.search(query.q, ["name", name]);
  if (query.group != null && query.group.trim() !== "") {
    filters.add(group, "=", query.group.trim());
  }
  return filters;
}

/** What each party still owes or is owed, by party id. */
async function outstanding(session: Session, kind: Kind, rows: readonly unknown[]): Promise<unknown> {
  const ids = rows.map((row) => text(row, "name"));
  if (ids.length === 0) return {};
  return session.frappe.call("omz_bridge.api.outstanding", { party_type: kindDoctype(kind), names: ids });
}

export function owed(totals: unknown, row: unknown): unknown {
  return docs.get(totals, text(row, "name")) ?? 0;
}

async function suppliersList(state: AppState, actor: Actor, query: GroupQuery): Promise<Items<Supplier>> {
  api.require(actor, READ);
  return withSession(state, actor, async (session) => {
    const paging = groupQueryPaging(query);
    const filters = groupQueryFilters(query, "supplier_name", "supplier_group");
    const found = await api.rows(session, ["supplier", SUPPLIER_FIELDS], filters, "supplier_name asc", paging);
    const totals = await outstanding(session, "supplier", found[1]);
    return api.page(
      state,
      session,
      ["supplier", (ctx: docs.Context, row: unknown) => docs.supplier(ctx, row, owed(totals, row))],
      found,
      paging,
    );
  });
}

async function supplierView(state: AppState, session: Session, doc: unknown): Promise<Supplier> {
  const totals = await outstanding(session, "supplier", [doc]);
  return api.one(state, session, "supplier", doc, (ctx: docs.Context, row: unknown) =>
    docs.supplier(ctx, row, owed(totals, row)),
  );
}

async function suppliersGet(state: AppState, actor: Actor, id: string): Promise<Supplier> {
  api.require(actor, READ);
  return withSession(state, actor, async (session) => {
    const doc = await session.frappe.get(kindDoctype("supplier"), id);
    return supplierView(state, session, doc);
  });
}

async function suppliersCreate(state: AppState, actor: Actor, body: writes.SupplierWrite): Promise<Supplier> {
  api.require(actor, WRITE);
  const doc = writes.supplier(body, "Create");
  return withSession(state, actor, async (session) => {
    const made = await session.frappe.insert(kindDoctype("supplier"), doc as Json);
    return supplierView(state, session, made);
  });
}

async function suppliersUpdate(state: AppState, actor: Actor, id: string, body: writes.SupplierWrite): Promise<Supplier> {
  api.require(actor, WRITE);
  const doc = writes.supplier(body, "Update");
  return withSession(state, actor, async (session) => {
    const changed = await session.frappe.update(kindDoctype("supplier"), id, doc as Json);
    return supplierView(state, session, changed);
  });
}

/** Deletes a supplier, customer or item nothing in the books uses; `409 erp_linked` says to disable it instead. */
async function remove(state: AppState, actor: Actor, kind: Kind, id: string): Promise<void> {
  api.require(actor, WRITE);
  await withSession(state, actor, async (session) => {
    try {
      await session.frappe.delete(kindDoctype(kind), id);
    } catch (error) {
      throw error instanceof ErpError ? api.inUse(kind, id, error) : error;
    }
  });
  await api.record(state, actor, [kind, "deleted"], id, {});
}

/** A list of customers. */
/**
 * A list of customers. `q`: matches the id and the name. `limit`: at most 200; 50 when absent. `cursor`:
 * `next_cursor` of the previous page. Every field an `Option`.
 */
export type CustomerQuery = z.output<typeof CustomerQuerySchema>;

async function customersList(state: AppState, actor: Actor, query: CustomerQuery): Promise<Items<Customer>> {
  api.require(actor, READ);
  return withSession(state, actor, async (session) => {
    const paging: Paging = { limit: query.limit, cursor: query.cursor };
    const filters = new Filters();
    filters.search(query.q, ["name", "customer_name"]);
    const found = await api.rows(session, ["customer", CUSTOMER_FIELDS], filters, "customer_name asc", paging);
    const totals = await outstanding(session, "customer", found[1]);
    return api.page(
      state,
      session,
      ["customer", (ctx: docs.Context, row: unknown) => docs.customer(ctx, row, owed(totals, row))],
      found,
      paging,
    );
  });
}

async function customerView(state: AppState, session: Session, doc: unknown): Promise<Customer> {
  const totals = await outstanding(session, "customer", [doc]);
  return api.one(state, session, "customer", doc, (ctx: docs.Context, row: unknown) =>
    docs.customer(ctx, row, owed(totals, row)),
  );
}

async function customersGet(state: AppState, actor: Actor, id: string): Promise<Customer> {
  api.require(actor, READ);
  return withSession(state, actor, async (session) => {
    const doc = await session.frappe.get(kindDoctype("customer"), id);
    return customerView(state, session, doc);
  });
}

async function customersCreate(state: AppState, actor: Actor, body: writes.CustomerWrite): Promise<Customer> {
  api.require(actor, WRITE);
  const doc = writes.customer(body, "Create");
  return withSession(state, actor, async (session) => {
    const made = await session.frappe.insert(kindDoctype("customer"), doc as Json);
    return customerView(state, session, made);
  });
}

async function customersUpdate(state: AppState, actor: Actor, id: string, body: writes.CustomerWrite): Promise<Customer> {
  api.require(actor, WRITE);
  const doc = writes.customer(body, "Update");
  return withSession(state, actor, async (session) => {
    const changed = await session.frappe.update(kindDoctype("customer"), id, doc as Json);
    return customerView(state, session, changed);
  });
}

async function itemsList(state: AppState, actor: Actor, query: GroupQuery): Promise<Items<Item>> {
  api.require(actor, READ);
  return withSession(state, actor, async (session) => {
    const paging = groupQueryPaging(query);
    const filters = groupQueryFilters(query, "item_name", "item_group");
    const found = await api.rows(session, ["item", ITEM_FIELDS], filters, "item_name asc", paging);
    return api.page(state, session, ["item", docs.item], found, paging);
  });
}

async function itemsGet(state: AppState, actor: Actor, id: string): Promise<Item> {
  api.require(actor, READ);
  return withSession(state, actor, async (session) => {
    const doc = await session.frappe.get(kindDoctype("item"), id);
    return api.one(state, session, "item", doc, docs.item);
  });
}

async function itemsCreate(state: AppState, actor: Actor, body: writes.ItemWrite): Promise<Item> {
  api.require(actor, WRITE);
  const doc = writes.item(body, "Create");
  return withSession(state, actor, async (session) => {
    const made = await session.frappe.insert(kindDoctype("item"), doc as Json);
    return api.one(state, session, "item", made, docs.item);
  });
}

async function itemsUpdate(state: AppState, actor: Actor, id: string, body: writes.ItemWrite): Promise<Item> {
  api.require(actor, WRITE);
  const doc = writes.item(body, "Update");
  return withSession(state, actor, async (session) => {
    const changed = await session.frappe.update(kindDoctype("item"), id, doc as Json);
    return api.one(state, session, "item", changed, docs.item);
  });
}
