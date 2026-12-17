//! Suppliers, customers and items.

use std::slice;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::get;
use axum::{Json, Router};
use omz_core::{Actor, AppState};
use serde::Deserialize;
use serde_json::{Value, json};
use utoipa::OpenApi;

use crate::api::{self, Query as Filters};
use crate::docs::{self, Customer, Item, Kind, Supplier};
use crate::keys::{Session, with_session};
use crate::model::{ErpResult, Items, Paging, text};
use crate::writes::Mode;
use crate::writes::{self, CustomerWrite, ItemWrite, SupplierWrite};
use crate::{READ, WRITE};

const SUPPLIER_FIELDS: [&str; 10] = [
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
const CUSTOMER_FIELDS: [&str; 7] = [
    "name",
    "customer_name",
    "customer_group",
    "email_id",
    "default_currency",
    "disabled",
    "modified",
];
const ITEM_FIELDS: [&str; 11] = [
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

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/erp/suppliers",
            get(suppliers_list).post(suppliers_create),
        )
        .route(
            "/api/v1/erp/suppliers/{id}",
            get(suppliers_get)
                .patch(suppliers_update)
                .delete(suppliers_delete),
        )
        .route(
            "/api/v1/erp/customers",
            get(customers_list).post(customers_create),
        )
        .route(
            "/api/v1/erp/customers/{id}",
            get(customers_get)
                .patch(customers_update)
                .delete(customers_delete),
        )
        .route("/api/v1/erp/items", get(items_list).post(items_create))
        .route(
            "/api/v1/erp/items/{id}",
            get(items_get).patch(items_update).delete(items_delete),
        )
}

#[derive(OpenApi)]
#[openapi(paths(
    suppliers_list,
    suppliers_get,
    suppliers_create,
    suppliers_update,
    suppliers_delete,
    customers_list,
    customers_get,
    customers_create,
    customers_update,
    customers_delete,
    items_list,
    items_get,
    items_create,
    items_update,
    items_delete
))]
pub(crate) struct PartiesApi;

/// A list of suppliers or items.
#[derive(Debug, Clone, Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub(crate) struct GroupQuery {
    /// Matches the id and the name.
    q: Option<String>,
    /// Only this group.
    group: Option<String>,
    /// At most 200; 50 when absent.
    limit: Option<u32>,
    /// `next_cursor` of the previous page.
    cursor: Option<String>,
}

impl GroupQuery {
    fn paging(&self) -> Paging {
        Paging {
            limit: self.limit,
            cursor: self.cursor.clone(),
        }
    }

    fn filters(&self, name: &str, group: &str) -> Filters {
        let mut filters = Filters::default();
        filters.search(self.q.as_ref(), &["name", name]);
        if let Some(wanted) = self.group.as_ref().filter(|g| !g.trim().is_empty()) {
            filters.add(group, "=", json!(wanted.trim()));
        }
        filters
    }
}

/// What each party still owes or is owed, by party id.
#[cfg_attr(test, mutants::skip)]
async fn outstanding(session: &Session, kind: Kind, rows: &[Value]) -> ErpResult<Value> {
    let ids: Vec<String> = rows.iter().map(|row| text(row, "name")).collect();
    if ids.is_empty() {
        return Ok(json!({}));
    }
    session
        .frappe
        .call(
            "omz_bridge.api.outstanding",
            &json!({"party_type": kind.doctype(), "names": ids}),
        )
        .await
}

fn owed(totals: &Value, row: &Value) -> Value {
    totals
        .get(text(row, "name"))
        .cloned()
        .unwrap_or_else(|| json!(0))
}

#[utoipa::path(get, path = "/api/v1/erp/suppliers", operation_id = "erp.suppliers_list", tag = "erp",
    summary = "List suppliers with what is still owed to each",
    params(GroupQuery),
    responses((status = 200, description = "A page of suppliers", body = Items<Supplier>)))]
async fn suppliers_list(
    State(state): State<AppState>,
    actor: Actor,
    Query(query): Query<GroupQuery>,
) -> ErpResult<Json<Items<Supplier>>> {
    api::require(&actor, READ)?;
    with_session(&state, &actor, |session| {
        let (state, query) = (state.clone(), query.clone());
        async move {
            let paging = query.paging();
            let filters = query.filters("supplier_name", "supplier_group");
            let found = api::rows(
                &session,
                (Kind::Supplier, &SUPPLIER_FIELDS),
                filters,
                "supplier_name asc",
                &paging,
            )
            .await?;
            let totals = outstanding(&session, Kind::Supplier, &found.1).await?;
            api::page(
                &state,
                &session,
                (Kind::Supplier, |ctx, row| {
                    docs::supplier(ctx, row, &owed(&totals, row))
                }),
                found,
                &paging,
            )
            .await
        }
    })
    .await
    .map(Json)
}

#[cfg_attr(test, mutants::skip)]
async fn supplier_view(state: &AppState, session: &Session, doc: Value) -> ErpResult<Supplier> {
    let totals = outstanding(session, Kind::Supplier, slice::from_ref(&doc)).await?;
    api::one(state, session, Kind::Supplier, doc, |ctx, row| {
        docs::supplier(ctx, row, &owed(&totals, row))
    })
    .await
}

#[utoipa::path(get, path = "/api/v1/erp/suppliers/{id}", operation_id = "erp.suppliers_get", tag = "erp",
    summary = "Get a supplier",
    params(("id" = String, Path, description = "The supplier's id")),
    responses((status = 200, description = "The supplier", body = Supplier), (status = 404, description = "No such supplier")))]
async fn suppliers_get(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> ErpResult<Json<Supplier>> {
    api::require(&actor, READ)?;
    with_session(&state, &actor, |session| {
        let (state, id) = (state.clone(), id.clone());
        async move {
            let doc = session.frappe.get(Kind::Supplier.doctype(), &id).await?;
            supplier_view(&state, &session, doc).await
        }
    })
    .await
    .map(Json)
}

#[utoipa::path(post, path = "/api/v1/erp/suppliers", operation_id = "erp.suppliers_create", tag = "erp",
    summary = "Add a supplier",
    request_body = SupplierWrite,
    responses((status = 200, description = "The new supplier", body = Supplier), (status = 422, description = "A field is wrong; error.fields names it")))]
async fn suppliers_create(
    State(state): State<AppState>,
    actor: Actor,
    Json(body): Json<SupplierWrite>,
) -> ErpResult<Json<Supplier>> {
    api::require(&actor, WRITE)?;
    let doc = writes::supplier(&body, Mode::Create)?;
    with_session(&state, &actor, |session| {
        let (state, doc) = (state.clone(), doc.clone());
        async move {
            let made = session
                .frappe
                .insert(Kind::Supplier.doctype(), &doc)
                .await?;
            supplier_view(&state, &session, made).await
        }
    })
    .await
    .map(Json)
}

#[utoipa::path(patch, path = "/api/v1/erp/suppliers/{id}", operation_id = "erp.suppliers_update", tag = "erp",
    summary = "Change a supplier; fields left out stay as they are",
    params(("id" = String, Path, description = "The supplier's id")),
    request_body = SupplierWrite,
    responses((status = 200, description = "The supplier", body = Supplier), (status = 422, description = "A field is wrong; error.fields names it")))]
async fn suppliers_update(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Json(body): Json<SupplierWrite>,
) -> ErpResult<Json<Supplier>> {
    api::require(&actor, WRITE)?;
    let doc = writes::supplier(&body, Mode::Update)?;
    with_session(&state, &actor, |session| {
        let (state, id, doc) = (state.clone(), id.clone(), doc.clone());
        async move {
            let changed = session
                .frappe
                .update(Kind::Supplier.doctype(), &id, &doc)
                .await?;
            supplier_view(&state, &session, changed).await
        }
    })
    .await
    .map(Json)
}

/// Deletes a supplier, customer or item nothing in the books uses; `409 erp_linked` says to disable it instead.
async fn remove(state: &AppState, actor: &Actor, kind: Kind, id: String) -> ErpResult<StatusCode> {
    api::require(actor, WRITE)?;
    with_session(state, actor, |session| {
        let id = id.clone();
        async move {
            session
                .frappe
                .delete(kind.doctype(), &id)
                .await
                .map_err(|error| api::in_use(kind, &id, error))
        }
    })
    .await?;
    api::record(state, actor, (kind, "deleted"), &id, &json!({})).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(delete, path = "/api/v1/erp/suppliers/{id}", operation_id = "erp.suppliers_delete", tag = "erp",
    summary = "Delete a supplier no document uses; one in use answers 409 erp_linked, so disable it instead",
    params(("id" = String, Path, description = "The supplier's id")),
    responses((status = 204, description = "Deleted"), (status = 404, description = "No such supplier"),
        (status = 409, description = "erp_linked: documents use it; set disabled with erp.suppliers_update instead")))]
async fn suppliers_delete(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> ErpResult<StatusCode> {
    remove(&state, &actor, Kind::Supplier, id).await
}

/// A list of customers.
#[derive(Debug, Clone, Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub(crate) struct CustomerQuery {
    /// Matches the id and the name.
    q: Option<String>,
    /// At most 200; 50 when absent.
    limit: Option<u32>,
    /// `next_cursor` of the previous page.
    cursor: Option<String>,
}

#[utoipa::path(get, path = "/api/v1/erp/customers", operation_id = "erp.customers_list", tag = "erp",
    summary = "List customers with what each still owes",
    params(CustomerQuery),
    responses((status = 200, description = "A page of customers", body = Items<Customer>)))]
async fn customers_list(
    State(state): State<AppState>,
    actor: Actor,
    Query(query): Query<CustomerQuery>,
) -> ErpResult<Json<Items<Customer>>> {
    api::require(&actor, READ)?;
    with_session(&state, &actor, |session| {
        let (state, query) = (state.clone(), query.clone());
        async move {
            let paging = Paging {
                limit: query.limit,
                cursor: query.cursor.clone(),
            };
            let mut filters = Filters::default();
            filters.search(query.q.as_ref(), &["name", "customer_name"]);
            let found = api::rows(
                &session,
                (Kind::Customer, &CUSTOMER_FIELDS),
                filters,
                "customer_name asc",
                &paging,
            )
            .await?;
            let totals = outstanding(&session, Kind::Customer, &found.1).await?;
            api::page(
                &state,
                &session,
                (Kind::Customer, |ctx, row| {
                    docs::customer(ctx, row, &owed(&totals, row))
                }),
                found,
                &paging,
            )
            .await
        }
    })
    .await
    .map(Json)
}

#[cfg_attr(test, mutants::skip)]
async fn customer_view(state: &AppState, session: &Session, doc: Value) -> ErpResult<Customer> {
    let totals = outstanding(session, Kind::Customer, slice::from_ref(&doc)).await?;
    api::one(state, session, Kind::Customer, doc, |ctx, row| {
        docs::customer(ctx, row, &owed(&totals, row))
    })
    .await
}

#[utoipa::path(get, path = "/api/v1/erp/customers/{id}", operation_id = "erp.customers_get", tag = "erp",
    summary = "Get a customer",
    params(("id" = String, Path, description = "The customer's id")),
    responses((status = 200, description = "The customer", body = Customer), (status = 404, description = "No such customer")))]
async fn customers_get(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> ErpResult<Json<Customer>> {
    api::require(&actor, READ)?;
    with_session(&state, &actor, |session| {
        let (state, id) = (state.clone(), id.clone());
        async move {
            let doc = session.frappe.get(Kind::Customer.doctype(), &id).await?;
            customer_view(&state, &session, doc).await
        }
    })
    .await
    .map(Json)
}

#[utoipa::path(post, path = "/api/v1/erp/customers", operation_id = "erp.customers_create", tag = "erp",
    summary = "Add a customer",
    request_body = CustomerWrite,
    responses((status = 200, description = "The new customer", body = Customer), (status = 422, description = "A field is wrong; error.fields names it")))]
async fn customers_create(
    State(state): State<AppState>,
    actor: Actor,
    Json(body): Json<CustomerWrite>,
) -> ErpResult<Json<Customer>> {
    api::require(&actor, WRITE)?;
    let doc = writes::customer(&body, Mode::Create)?;
    with_session(&state, &actor, |session| {
        let (state, doc) = (state.clone(), doc.clone());
        async move {
            let made = session
                .frappe
                .insert(Kind::Customer.doctype(), &doc)
                .await?;
            customer_view(&state, &session, made).await
        }
    })
    .await
    .map(Json)
}

#[utoipa::path(patch, path = "/api/v1/erp/customers/{id}", operation_id = "erp.customers_update", tag = "erp",
    summary = "Change a customer, or disable one; fields left out stay as they are",
    params(("id" = String, Path, description = "The customer's id")),
    request_body = CustomerWrite,
    responses((status = 200, description = "The customer", body = Customer), (status = 422, description = "A field is wrong; error.fields names it")))]
async fn customers_update(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Json(body): Json<CustomerWrite>,
) -> ErpResult<Json<Customer>> {
    api::require(&actor, WRITE)?;
    let doc = writes::customer(&body, Mode::Update)?;
    with_session(&state, &actor, |session| {
        let (state, id, doc) = (state.clone(), id.clone(), doc.clone());
        async move {
            let changed = session
                .frappe
                .update(Kind::Customer.doctype(), &id, &doc)
                .await?;
            customer_view(&state, &session, changed).await
        }
    })
    .await
    .map(Json)
}

#[utoipa::path(delete, path = "/api/v1/erp/customers/{id}", operation_id = "erp.customers_delete", tag = "erp",
    summary = "Delete a customer no document uses; one in use answers 409 erp_linked, so disable it instead",
    params(("id" = String, Path, description = "The customer's id")),
    responses((status = 204, description = "Deleted"), (status = 404, description = "No such customer"),
        (status = 409, description = "erp_linked: documents use it; set disabled with erp.customers_update instead")))]
async fn customers_delete(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> ErpResult<StatusCode> {
    remove(&state, &actor, Kind::Customer, id).await
}

#[utoipa::path(get, path = "/api/v1/erp/items", operation_id = "erp.items_list", tag = "erp",
    summary = "List items: what the company buys and sells",
    params(GroupQuery),
    responses((status = 200, description = "A page of items", body = Items<Item>)))]
async fn items_list(
    State(state): State<AppState>,
    actor: Actor,
    Query(query): Query<GroupQuery>,
) -> ErpResult<Json<Items<Item>>> {
    api::require(&actor, READ)?;
    with_session(&state, &actor, |session| {
        let (state, query) = (state.clone(), query.clone());
        async move {
            let paging = query.paging();
            let filters = query.filters("item_name", "item_group");
            let found = api::rows(
                &session,
                (Kind::Item, &ITEM_FIELDS),
                filters,
                "item_name asc",
                &paging,
            )
            .await?;
            api::page(&state, &session, (Kind::Item, docs::item), found, &paging).await
        }
    })
    .await
    .map(Json)
}

#[utoipa::path(get, path = "/api/v1/erp/items/{id}", operation_id = "erp.items_get", tag = "erp",
    summary = "Get an item",
    params(("id" = String, Path, description = "The item code")),
    responses((status = 200, description = "The item", body = Item), (status = 404, description = "No such item")))]
async fn items_get(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> ErpResult<Json<Item>> {
    api::require(&actor, READ)?;
    with_session(&state, &actor, |session| {
        let (state, id) = (state.clone(), id.clone());
        async move {
            let doc = session.frappe.get(Kind::Item.doctype(), &id).await?;
            api::one(&state, &session, Kind::Item, doc, docs::item).await
        }
    })
    .await
    .map(Json)
}

#[utoipa::path(post, path = "/api/v1/erp/items", operation_id = "erp.items_create", tag = "erp",
    summary = "Add an item",
    request_body = ItemWrite,
    responses((status = 200, description = "The new item", body = Item), (status = 422, description = "A field is wrong; error.fields names it")))]
async fn items_create(
    State(state): State<AppState>,
    actor: Actor,
    Json(body): Json<ItemWrite>,
) -> ErpResult<Json<Item>> {
    api::require(&actor, WRITE)?;
    let doc = writes::item(&body, Mode::Create)?;
    with_session(&state, &actor, |session| {
        let (state, doc) = (state.clone(), doc.clone());
        async move {
            let made = session.frappe.insert(Kind::Item.doctype(), &doc).await?;
            api::one(&state, &session, Kind::Item, made, docs::item).await
        }
    })
    .await
    .map(Json)
}

#[utoipa::path(patch, path = "/api/v1/erp/items/{id}", operation_id = "erp.items_update", tag = "erp",
    summary = "Change an item; the code stays, fields left out stay as they are",
    params(("id" = String, Path, description = "The item code")),
    request_body = ItemWrite,
    responses((status = 200, description = "The item", body = Item), (status = 422, description = "A field is wrong; error.fields names it")))]
async fn items_update(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Json(body): Json<ItemWrite>,
) -> ErpResult<Json<Item>> {
    api::require(&actor, WRITE)?;
    let doc = writes::item(&body, Mode::Update)?;
    with_session(&state, &actor, |session| {
        let (state, id, doc) = (state.clone(), id.clone(), doc.clone());
        async move {
            let changed = session
                .frappe
                .update(Kind::Item.doctype(), &id, &doc)
                .await?;
            api::one(&state, &session, Kind::Item, changed, docs::item).await
        }
    })
    .await
    .map(Json)
}

#[utoipa::path(delete, path = "/api/v1/erp/items/{id}", operation_id = "erp.items_delete", tag = "erp",
    summary = "Delete an item no document or stock uses; one in use answers 409 erp_linked, so disable it instead",
    params(("id" = String, Path, description = "The item code")),
    responses((status = 204, description = "Deleted"), (status = 404, description = "No such item"),
        (status = 409, description = "erp_linked: documents use it; set disabled with erp.items_update instead")))]
async fn items_delete(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> ErpResult<StatusCode> {
    remove(&state, &actor, Kind::Item, id).await
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{GroupQuery, owed};

    #[test]
    fn group_lists_search_and_filter() {
        let query = GroupQuery {
            q: Some("cal".to_owned()),
            group: Some(" Raw Material ".to_owned()),
            limit: Some(5),
            cursor: None,
        };
        assert_eq!(query.paging().limit(), 5);
        let filters = query.filters("supplier_name", "supplier_group");
        assert_eq!(
            filters.filters,
            [json!(["supplier_group", "=", "Raw Material"])]
        );
        assert_eq!(filters.or_filters.len(), 2);
        assert_eq!(
            GroupQuery::default()
                .filters("item_name", "item_group")
                .filters,
            Vec::<serde_json::Value>::new()
        );
    }

    #[test]
    fn parties_without_bills_owe_nothing() {
        let totals = json!({"Calder": 22680.0});
        assert_eq!(owed(&totals, &json!({"name": "Calder"})), json!(22680.0));
        assert_eq!(owed(&totals, &json!({"name": "Mesa"})), json!(0));
    }
}
