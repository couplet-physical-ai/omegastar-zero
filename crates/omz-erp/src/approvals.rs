//! Approvals: drafts waiting for someone to approve or reject them.
//! With an approval workflow the actions are its transitions; without one,
//! a draft the caller may submit can be approved (submitted) or rejected.

use std::slice;

use axum::extract::{Path, Query, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use omz_core::{Actor, AppState};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::{OpenApi, ToSchema};

use crate::READ;
use crate::api;
use crate::docs::{Context, Kind, Person, time};
use crate::keys::with_session;
use crate::model::{ErpError, ErpResult, Items, Money, Paging, optional, text};

/// The document types approvals cover.
pub(crate) const APPROVABLE: [Kind; 3] = [Kind::PurchaseOrder, Kind::Bill, Kind::Invoice];

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/v1/erp/approvals", get(approvals_list))
        .route("/api/v1/erp/approvals/{doctype}/{id}", post(approvals_act))
}

#[derive(OpenApi)]
#[openapi(paths(approvals_list, approvals_act))]
pub(crate) struct ApprovalsApi;

/// A draft waiting for approval.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub(crate) struct Approval {
    /// `purchase_order`, `bill` or `invoice`.
    pub(crate) doctype: String,
    pub(crate) id: String,
    /// The supplier's or customer's name.
    pub(crate) title: String,
    pub(crate) total: Money,
    pub(crate) workflow_state: Option<String>,
    /// What the caller may do, such as `Approve` and `Reject`; empty when they may not act.
    pub(crate) actions: Vec<String>,
    pub(crate) requested_by: Person,
    pub(crate) modified: String,
    pub(crate) desk_url: String,
}

/// An approval as the bridge reports it, in the API's shape.
pub(crate) fn approval(ctx: &Context, row: &Value) -> Approval {
    let doctype = text(row, "doctype");
    let kind = Kind::from_doctype(&doctype);
    let id = text(row, "name");
    let currency = optional(row, "currency").unwrap_or_else(|| ctx.currency.clone());
    Approval {
        doctype: kind.map_or_else(|| doctype.clone(), |kind| kind.slug().to_owned()),
        title: optional(row, "title").unwrap_or_else(|| id.clone()),
        total: Money::of(row.get("total").unwrap_or(&Value::Null), &currency),
        workflow_state: optional(row, "workflow_state"),
        actions: row
            .get("actions")
            .and_then(Value::as_array)
            .map(|actions| {
                actions
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default(),
        requested_by: ctx.person(&text(row, "owner")),
        modified: time(&text(row, "modified")),
        desk_url: kind.map(|kind| ctx.desk_url(kind, &id)).unwrap_or_default(),
        id,
    }
}

/// The approvals list.
#[derive(Debug, Clone, Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub(crate) struct ApprovalQuery {
    /// Only drafts the caller can act on; true when absent.
    mine: Option<bool>,
    /// At most 200; 50 when absent.
    limit: Option<u32>,
    /// `next_cursor` of the previous page.
    cursor: Option<String>,
}

#[utoipa::path(get, path = "/api/v1/erp/approvals", operation_id = "erp.approvals_list", tag = "erp",
    summary = "List purchase orders, bills and invoices waiting for approval, newest first",
    params(ApprovalQuery),
    responses((status = 200, description = "A page of approvals", body = Items<Approval>)))]
async fn approvals_list(
    State(state): State<AppState>,
    actor: Actor,
    Query(query): Query<ApprovalQuery>,
) -> ErpResult<Json<Items<Approval>>> {
    api::require(&actor, READ)?;
    let paging = Paging {
        limit: query.limit,
        cursor: query.cursor.clone(),
    };
    let start = paging.start()?;
    let mine = query.mine.unwrap_or(true);
    with_session(&state, &actor, |session| {
        let (state, paging) = (state.clone(), paging.clone());
        async move {
            let args = json!({"start": start, "limit": paging.limit().saturating_add(1), "mine": u8::from(mine)});
            let found = session.frappe.call("omz_bridge.api.approvals", &args).await?;
            let rows: Vec<Value> = found
                .get("items")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let ctx = api::context(&state, &session.engine, Kind::PurchaseOrder, &rows).await?;
            Ok(paging.page(start, rows.iter().map(|row| approval(&ctx, row)).collect()))
        }
    })
    .await
    .map(Json)
}

/// An approval action.
#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct Act {
    /// One of the approval's `actions`, such as `Approve` or `Reject`.
    action: String,
    /// Why; kept as a comment on the document.
    reason: Option<String>,
}

/// A type approvals cover, from a path.
pub(crate) fn approvable(slug: &str) -> ErpResult<Kind> {
    let kind = api::kind(slug)?;
    if APPROVABLE.contains(&kind) {
        Ok(kind)
    } else {
        Err(ErpError::field(
            "doctype",
            "approvals cover purchase_order, bill and invoice",
        ))
    }
}

/// A refusal without a field names `action`, the body's only required field.
fn about_action(error: ErpError) -> ErpError {
    match error {
        ErpError::Invalid {
            fields, message, ..
        } if fields.is_empty() => ErpError::field("action", &message),
        other @ (ErpError::Core(_) | ErpError::Invalid { .. }) => other,
    }
}

#[utoipa::path(post, path = "/api/v1/erp/approvals/{doctype}/{id}", operation_id = "erp.approvals_act", tag = "erp",
    summary = "Approve or reject a draft, or take another action of its approval workflow",
    params(("doctype" = String, Path, description = "purchase_order, bill or invoice"), ("id" = String, Path, description = "The document's id")),
    request_body = Act,
    extensions(("x-omz-destructive" = json!(true))),
    responses((status = 200, description = "The approval after the action", body = Approval), (status = 422, description = "Not an action of this approval")))]
async fn approvals_act(
    State(state): State<AppState>,
    actor: Actor,
    Path((doctype, id)): Path<(String, String)>,
    Json(body): Json<Act>,
) -> ErpResult<Json<Approval>> {
    api::require_approver(&actor)?;
    let kind = approvable(&doctype)?;
    if body.action.trim().is_empty() {
        return Err(ErpError::field("action", "is required"));
    }
    with_session(&state, &actor, |session| {
        let (state, id, body) = (state.clone(), id.clone(), body.clone());
        async move {
            let args = json!({"doctype": kind.doctype(), "name": id, "action": body.action.trim(), "reason": body.reason});
            let row = session
                .frappe
                .call("omz_bridge.api.act", &args)
                .await
                .map_err(about_action)?;
            let ctx = api::context(&state, &session.engine, kind, slice::from_ref(&row)).await?;
            Ok(approval(&ctx, &row))
        }
    })
    .await
    .map(Json)
}

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, HashMap};

    use omz_core::Error;
    use serde_json::json;

    use super::{about_action, approvable, approval};
    use crate::docs::{Context, Kind};
    use crate::model::ErpError;

    #[test]
    fn approvals_show_the_party_total_and_who_asked() {
        let ctx = Context {
            currency: "USD".to_owned(),
            desk: Some("https://erp.example.com".to_owned()),
            names: HashMap::from([("ada@example.com".to_owned(), "Ada Lovelace".to_owned())]),
            submitters: HashMap::new(),
        };
        let row = json!({"doctype": "Purchase Invoice", "name": "ACC-PINV-2026-00004", "title": "Mesa Logistics",
            "total": 4350, "currency": "USD", "workflow_state": null, "docstatus": 0, "owner": "Ada@example.com",
            "modified": "2026-12-16 09:30:00.5", "actions": ["Approve", "Reject", 3]});
        let found = approval(&ctx, &row);
        assert_eq!(found.doctype, "bill");
        assert_eq!(found.id, "ACC-PINV-2026-00004");
        assert_eq!(found.title, "Mesa Logistics");
        assert_eq!(found.total.amount, "4350.00");
        assert_eq!(found.actions, ["Approve", "Reject"]);
        assert_eq!(found.requested_by.name, "Ada Lovelace");
        assert_eq!(found.modified, "2026-12-16T09:30:00Z");
        assert_eq!(
            found.desk_url,
            "https://erp.example.com/app/purchase-invoice/ACC-PINV-2026-00004"
        );
        let odd = approval(
            &ctx,
            &json!({"doctype": "Journal Entry", "name": "J1", "total": 1, "currency": "EUR"}),
        );
        assert_eq!(odd.doctype, "Journal Entry");
        assert_eq!(odd.title, "J1");
        assert_eq!(odd.total.currency, "EUR");
        assert!(odd.actions.is_empty() && odd.desk_url.is_empty());
    }

    #[test]
    fn only_orders_bills_and_invoices_have_approvals() {
        assert_eq!(approvable("bill").ok(), Some(Kind::Bill));
        assert!(matches!(
            approvable("supplier"),
            Err(ErpError::Invalid { .. })
        ));
        assert!(matches!(
            approvable("nope"),
            Err(ErpError::Core(Error::NotFound { .. }))
        ));
    }

    #[test]
    fn refusals_name_the_action() {
        let plain = ErpError::Invalid {
            code: "erp_invalid",
            message: "Ship is not an action".to_owned(),
            fields: BTreeMap::new(),
        };
        let ErpError::Invalid { fields, .. } = about_action(plain) else {
            panic!("changed kind");
        };
        assert_eq!(
            fields.get("action").map(String::as_str),
            Some("Ship is not an action")
        );
        let named = ErpError::field("qty", "bad");
        let ErpError::Invalid { fields, .. } = about_action(named) else {
            panic!("changed kind");
        };
        assert!(fields.contains_key("qty"));
        assert!(matches!(
            about_action(ErpError::Core(Error::Unauthorized)),
            ErpError::Core(Error::Unauthorized)
        ));
    }
}
