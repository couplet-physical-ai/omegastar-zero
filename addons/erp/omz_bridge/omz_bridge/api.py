"""Calls only the OMZ service account may make: people's ERPNext users, roles and API keys."""

import json

import frappe

from omz_bridge import roles


def _require_service():
    if roles.SERVICE_ROLE not in frappe.get_roles():
        frappe.throw("Only the Omegastar Zero service may call this.", frappe.PermissionError)


def _permissions(value) -> list:
    if isinstance(value, str):
        value = json.loads(value or "[]")
    return [str(p) for p in (value or [])]


def _refuse_protected(user: str):
    if user in ("Administrator", "Guest") or roles.SERVICE_ROLE in frappe.get_roles(user):
        frappe.throw("Refusing to act for a built-in account.", frappe.PermissionError)


def _free_email(email: str):
    """Moves Administrator's placeholder email aside when a person has it, so they get a user of their own."""
    if frappe.db.get_value("User", "Administrator", "email") == email:
        frappe.db.set_value("User", "Administrator", "email", roles.ADMINISTRATOR_EMAIL, update_modified=False)


def _user_of(email: str) -> str | None:
    """The user named by `email`, else the one whose email it is."""
    if frappe.db.exists("User", email):
        return email
    return frappe.db.get_value("User", {"email": email}, "name")


def _ensure_user(email: str, full_name: str) -> str:
    _free_email(email)
    found = _user_of(email)
    if found:
        return found
    first, _, last = (full_name or email.split("@")[0]).partition(" ")
    doc = frappe.get_doc(
        {
            "doctype": "User",
            "email": email,
            "first_name": first or email,
            "last_name": last or None,
            "user_type": "System User",
            "send_welcome_email": 0,
        }
    )
    doc.flags.ignore_permissions = True
    doc.insert(ignore_permissions=True)
    return doc.name


@frappe.whitelist(methods=["POST"])
def provision(email: str, full_name: str = "", permissions=None):
    """Creates or updates the person's user, syncs their roles and issues a fresh key and secret."""
    _require_service()
    user = _ensure_user(email, full_name)
    _refuse_protected(user)
    granted = roles.apply(user, _permissions(permissions))
    doc = frappe.get_doc("User", user)
    if not doc.enabled:
        doc.enabled = 1
    secret = frappe.generate_hash(length=20)
    if not doc.api_key:
        doc.api_key = frappe.generate_hash(length=15)
    doc.api_secret = secret
    doc.flags.ignore_permissions = True
    doc.save(ignore_permissions=True)
    return {"user": user, "api_key": doc.api_key, "api_secret": secret, "roles": granted}


@frappe.whitelist(methods=["POST"])
def revoke(email: str):
    """Makes the person's key useless: a new secret nobody holds."""
    _require_service()
    user = _user_of(email)
    if not user:
        return {"user": email, "revoked": False}
    _refuse_protected(user)
    doc = frappe.get_doc("User", user)
    doc.api_secret = frappe.generate_hash(length=32)
    doc.flags.ignore_permissions = True
    doc.save(ignore_permissions=True)
    return {"user": user, "revoked": True}


@frappe.whitelist(methods=["POST"])
def set_enabled(email: str, enabled=1):
    """Turns the person's user on or off; off also revokes their key."""
    _require_service()
    user = _user_of(email)
    if not user:
        return {"user": email, "enabled": None}
    _refuse_protected(user)
    doc = frappe.get_doc("User", user)
    doc.enabled = 1 if frappe.utils.cint(enabled) else 0
    if not doc.enabled:
        doc.api_secret = frappe.generate_hash(length=32)
    doc.flags.ignore_permissions = True
    doc.save(ignore_permissions=True)
    return {"user": user, "enabled": bool(doc.enabled)}


@frappe.whitelist(methods=["GET", "POST"])
def users():
    """Every system user with a managed role, for the admin user sync."""
    _require_service()
    managed = roles.managed_roles()
    rows = frappe.get_all(
        "Has Role",
        filters={"parenttype": "User", "role": ["in", sorted(managed)]},
        fields=["parent", "role"],
    )
    found = {}
    for row in rows:
        found.setdefault(row.parent, []).append(row.role)
    enabled = {
        u.name: bool(u.enabled)
        for u in frappe.get_all("User", filters={"name": ["in", list(found)]}, fields=["name", "enabled"])
    }
    return [
        {"user": user, "enabled": enabled.get(user, False), "roles": sorted(found[user])}
        for user in sorted(found)
        if user not in ("Administrator", "Guest")
    ]


@frappe.whitelist(methods=["POST"])
def reconfigure(config):
    """Runs the site configuration again (host name, sign-in, role map, webhooks), without a new service key."""
    _require_service()
    from omz_bridge import setup

    cfg = json.loads(config) if isinstance(config, str) else dict(config or {})
    cfg["issue_service_key"] = False
    return setup.configure(cfg)


@frappe.whitelist(methods=["GET", "POST"])
def role_map():
    _require_service()
    return roles.role_map()


# Calls people make with their own key. Each runs as that person, with ERPNext's permission checks.


def _signed_in():
    if frappe.session.user in (None, "Guest"):
        frappe.throw("Sign in first.", frappe.AuthenticationError)


COUNTED = {
    "purchase_orders": ("Purchase Order", [["docstatus", "<", 2]]),
    "bills": ("Purchase Invoice", [["docstatus", "<", 2]]),
    "invoices": ("Sales Invoice", [["docstatus", "<", 2]]),
    "payments": ("Payment Entry", [["docstatus", "<", 2]]),
    "suppliers": ("Supplier", [["disabled", "=", 0]]),
    "customers": ("Customer", [["disabled", "=", 0]]),
    "items": ("Item", [["disabled", "=", 0]]),
}


def _count(doctype: str, filters) -> int | None:
    if not frappe.has_permission(doctype, "read"):
        return None
    # Frappe 16 refuses SQL functions written as field strings; counting the names works on every version.
    return len(frappe.get_list(doctype, filters=filters, pluck="name", limit_page_length=0))


@frappe.whitelist(methods=["GET", "POST"])
def info():
    """The caller's user and roles, the default company with its currency, and how many documents they can see."""
    _signed_in()
    company = frappe.defaults.get_user_default("Company") or frappe.db.get_single_value(
        "Global Defaults", "default_company"
    )
    currency = frappe.db.get_value("Company", company, "default_currency") if company else None
    counts = {key: _count(doctype, filters) for key, (doctype, filters) in COUNTED.items()}
    counts["approvals"] = len(_pending(True))
    return {
        "user": frappe.session.user,
        "full_name": frappe.utils.get_fullname(frappe.session.user),
        "roles": sorted(r for r in frappe.get_roles() if r not in ("All", "Guest")),
        "company": company,
        "currency": currency,
        "counts": {k: v for k, v in counts.items() if v is not None},
    }


@frappe.whitelist(methods=["POST"])
def submit(doctype: str, name: str):
    """Submits a draft; ERPNext checks the caller may."""
    _signed_in()
    doc = frappe.get_doc(doctype, name)
    doc.submit()
    return doc.as_dict(convert_dates_to_str=True)


BILL_FIELDS = ("bill_no", "bill_date", "due_date", "posting_date", "set_posting_time")


@frappe.whitelist(methods=["POST"])
def bill_from_po(name: str, values=None):
    """A draft bill (Purchase Invoice) with the lines of a submitted purchase order, and `values` such as `bill_no`."""
    _signed_in()
    from erpnext.buying.doctype.purchase_order.purchase_order import make_purchase_invoice

    extra = json.loads(values) if isinstance(values, str) else (values or {})
    doc = make_purchase_invoice(name)
    doc.update({k: v for k, v in extra.items() if k in BILL_FIELDS})
    if extra.get("posting_date"):
        doc.set_posting_time = 1
    if extra.get("due_date"):
        # The order's payment schedule sets the due date otherwise; a date given wins.
        doc.payment_terms_template = None
        doc.set("payment_schedule", [])
    doc.insert()
    return doc.as_dict(convert_dates_to_str=True)


@frappe.whitelist(methods=["POST"])
def receive_po(name: str, lines=None):
    """Records goods received against a submitted purchase order: a submitted Purchase Receipt.

    `lines` is a list of `{"item_code", "qty"}`; absent, everything still due is received.
    """
    _signed_in()
    from erpnext.buying.doctype.purchase_order.purchase_order import make_purchase_receipt

    wanted = json.loads(lines) if isinstance(lines, str) else lines
    doc = make_purchase_receipt(name)
    if wanted:
        qty = {}
        for line in wanted:
            qty[line["item_code"]] = qty.get(line["item_code"], 0) + frappe.utils.flt(line["qty"])
        kept = []
        for row in doc.items:
            left = qty.get(row.item_code, 0)
            if left <= 0:
                continue
            row.qty = min(row.qty, left)
            row.received_qty = row.qty
            qty[row.item_code] = left - row.qty
            kept.append(row)
        doc.set("items", kept)
        if not kept:
            frappe.throw("None of the lines match the purchase order.")
    doc.insert()
    doc.submit()
    return doc.as_dict(convert_dates_to_str=True)


def _payment(dt: str, dn: str, amount=None, mode_of_payment=None, reference_no=None, reference_date=None, posting_date=None, submit=True):
    from erpnext.accounts.doctype.payment_entry.payment_entry import get_payment_entry

    amount = frappe.utils.flt(amount) if amount not in (None, "") else None
    pe = get_payment_entry(dt, dn, party_amount=amount)
    if posting_date:
        pe.posting_date = posting_date
    if mode_of_payment:
        pe.mode_of_payment = mode_of_payment
    pe.reference_no = reference_no or dn
    pe.reference_date = reference_date or frappe.utils.nowdate()
    pe.insert()
    if frappe.utils.cint(submit):
        pe.submit()
    return pe.as_dict(convert_dates_to_str=True)


@frappe.whitelist(methods=["POST"])
def pay_bill(name: str, amount=None, mode_of_payment=None, reference_no=None, reference_date=None, posting_date=None, submit=1):
    """Pays a submitted bill, in full when `amount` is absent."""
    _signed_in()
    return _payment("Purchase Invoice", name, amount, mode_of_payment, reference_no, reference_date, posting_date, submit)


@frappe.whitelist(methods=["POST"])
def receive_payment(name: str, amount=None, mode_of_payment=None, reference_no=None, reference_date=None, posting_date=None, submit=1):
    """Records a customer's payment of a submitted invoice, in full when `amount` is absent."""
    _signed_in()
    return _payment("Sales Invoice", name, amount, mode_of_payment, reference_no, reference_date, posting_date, submit)


APPROVABLE = ("Purchase Order", "Purchase Invoice", "Sales Invoice")


def _workflow(doctype: str):
    from frappe.model.workflow import get_workflow_name

    return get_workflow_name(doctype)


PARTY_NAME = {
    "Purchase Order": "supplier_name",
    "Purchase Invoice": "supplier_name",
    "Sales Invoice": "customer_name",
}


def _actions(doc, workflow) -> list:
    from frappe.model.workflow import get_transitions

    if workflow:
        return sorted({t.action for t in get_transitions(doc)})
    if doc.docstatus == 0 and frappe.has_permission(doc.doctype, "submit", doc):
        return ["Approve", "Reject"]
    return []


def _approval(doc, actions) -> dict:
    return {
        "doctype": doc.doctype,
        "name": doc.name,
        "title": doc.get(PARTY_NAME.get(doc.doctype, "title")) or doc.name,
        "total": doc.get("grand_total"),
        "currency": doc.get("currency"),
        "workflow_state": doc.get("workflow_state"),
        "docstatus": doc.docstatus,
        "owner": doc.owner,
        "modified": str(doc.modified),
        "actions": actions,
    }


def _pending(mine: bool) -> list:
    found = []
    for doctype in APPROVABLE:
        if not frappe.has_permission(doctype, "read"):
            continue
        workflow = _workflow(doctype)
        names = frappe.get_list(
            doctype, filters={"docstatus": 0}, pluck="name", order_by="modified desc", limit_page_length=500
        )
        for name in names:
            doc = frappe.get_doc(doctype, name)
            actions = _actions(doc, workflow)
            if actions or not mine:
                found.append(_approval(doc, actions))
    found.sort(key=lambda row: (row["modified"], row["doctype"], row["name"]), reverse=True)
    return found


@frappe.whitelist(methods=["GET", "POST"])
def approvals(start=0, limit=50, mine=1):
    """Drafts waiting for approval, newest first. With `mine`, only those the caller can act on: by workflow
    transition when the doctype has a workflow, else drafts the caller may submit."""
    _signed_in()
    start = max(0, frappe.utils.cint(start))
    limit = max(1, min(frappe.utils.cint(limit) or 50, 201))
    found = _pending(bool(frappe.utils.cint(mine)))
    return {"items": found[start : start + limit], "more": len(found) > start + limit}


@frappe.whitelist(methods=["POST"])
def act(doctype: str, name: str, action: str, reason=None):
    """Approves or rejects a draft: the workflow action when the doctype has one, else submit or a comment."""
    _signed_in()
    if doctype not in APPROVABLE:
        frappe.throw(f"{doctype} has no approvals.")
    doc = frappe.get_doc(doctype, name)
    if _workflow(doctype):
        from frappe.model.workflow import apply_workflow

        allowed = {a.lower(): a for a in _actions(doc, True)}
        if action.lower() not in allowed:
            frappe.throw(f"{action} is not an action of this approval; use one of {', '.join(allowed.values())}.")
        doc = apply_workflow(doc, allowed[action.lower()])
    elif action.lower() == "approve":
        doc.submit()
    elif action.lower() == "reject":
        doc.check_permission("submit")
        doc.add_comment("Comment", f"Rejected: {reason}" if reason else "Rejected")
    else:
        frappe.throw(f"Unknown action {action}; use approve or reject.")
    if reason and action.lower() != "reject":
        doc.add_comment("Comment", reason)
    doc = frappe.get_doc(doctype, name)
    return _approval(doc, _actions(doc, _workflow(doctype)))


@frappe.whitelist(methods=["POST"])
def attach(doctype: str, name: str, filename: str, content: str, is_private=1):
    """Attaches a file, sent as base64, to a document the caller can read."""
    _signed_in()
    import base64

    frappe.has_permission(doctype, "read", name, throw=True)
    data = base64.b64decode(content, validate=True)
    doc = frappe.get_doc(
        {
            "doctype": "File",
            "file_name": filename,
            "attached_to_doctype": doctype,
            "attached_to_name": name,
            "is_private": frappe.utils.cint(is_private),
            "content": data,
        }
    )
    doc.insert(ignore_permissions=True)
    return {
        "name": doc.name,
        "file_name": doc.file_name,
        "file_url": doc.file_url,
        "file_size": doc.file_size,
        "is_private": doc.is_private,
        "creation": str(doc.creation),
    }


@frappe.whitelist(methods=["GET", "POST"])
def files(doctype: str, name: str):
    _signed_in()
    frappe.has_permission(doctype, "read", name, throw=True)
    return frappe.get_all(
        "File",
        filters={"attached_to_doctype": doctype, "attached_to_name": name},
        fields=["name", "file_name", "file_url", "file_size", "is_private", "creation"],
        order_by="creation desc",
    )


@frappe.whitelist(methods=["GET", "POST"])
def comments(doctype: str, name: str):
    _signed_in()
    frappe.has_permission(doctype, "read", name, throw=True)
    return frappe.get_all(
        "Comment",
        filters={"reference_doctype": doctype, "reference_name": name, "comment_type": "Comment"},
        fields=["name", "content", "comment_email", "comment_by", "creation"],
        order_by="creation desc",
    )


@frappe.whitelist(methods=["POST"])
def comment(doctype: str, name: str, content: str):
    _signed_in()
    frappe.has_permission(doctype, "read", name, throw=True)
    doc = frappe.get_doc(doctype, name)
    row = doc.add_comment("Comment", content)
    return {
        "name": row.name,
        "content": row.content,
        "comment_email": row.comment_email,
        "comment_by": row.comment_by,
        "creation": str(row.creation),
    }


@frappe.whitelist(methods=["GET", "POST"])
def workflows():
    """The document types an active approval workflow covers."""
    _signed_in()
    return sorted(doctype for doctype in APPROVABLE if _workflow(doctype))


OWED = {"Supplier": ("Purchase Invoice", "supplier"), "Customer": ("Sales Invoice", "customer")}


@frappe.whitelist(methods=["GET", "POST"])
def outstanding(party_type: str, names=None):
    """What is still owed on the submitted bills or invoices of each named supplier or customer."""
    _signed_in()
    if party_type not in OWED:
        frappe.throw(f"{party_type} has no outstanding amounts.")
    doctype, field = OWED[party_type]
    if not frappe.has_permission(doctype, "read"):
        return {}
    names = frappe.parse_json(names) if isinstance(names, str) else list(names or [])
    if not names:
        return {}
    rows = frappe.get_list(
        doctype,
        filters={"docstatus": 1, field: ["in", names]},
        fields=[field, "outstanding_amount"],
        limit_page_length=0,
    )
    totals = {}
    for row in rows:
        totals[row[field]] = totals.get(row[field], 0) + (row.outstanding_amount or 0)
    return totals


REPORTS = (
    "General Ledger",
    "Trial Balance",
    "Profit and Loss Statement",
    "Balance Sheet",
    "Cash Flow",
    "Accounts Payable",
    "Accounts Receivable",
    "Purchase Register",
)
STATEMENTS = ("Profit and Loss Statement", "Balance Sheet", "Cash Flow")


def report_filters(name: str, company: str, fiscal_year, from_date: str, to_date: str, extra: dict) -> dict:
    """The filters each allowed report needs, from a date range and the optional supplier, customer or account."""
    found = {"company": company}
    supplier, customer, account = extra.get("supplier"), extra.get("customer"), extra.get("account")
    if name == "General Ledger":
        found.update(from_date=from_date, to_date=to_date, group_by="Group by Voucher (Consolidated)")
        if supplier or customer:
            found.update(party_type="Supplier" if supplier else "Customer", party=[supplier or customer])
        if account:
            found["account"] = [account]
    elif name == "Trial Balance":
        found.update(fiscal_year=fiscal_year, from_date=from_date, to_date=to_date, show_net_values=1)
    elif name in STATEMENTS:
        found.update(
            filter_based_on="Date Range",
            period_start_date=from_date,
            period_end_date=to_date,
            from_fiscal_year=fiscal_year,
            to_fiscal_year=fiscal_year,
            periodicity="Yearly",
        )
    elif name in ("Accounts Payable", "Accounts Receivable"):
        party = supplier if name == "Accounts Payable" else customer
        found.update(
            report_date=to_date,
            ageing_based_on="Due Date",
            calculate_ageing_with="Report Date",
            range="30, 60, 90, 120",
            range1=30,
            range2=60,
            range3=90,
            range4=120,
            party_type="Supplier" if name == "Accounts Payable" else "Customer",
        )
        if party:
            found["party"] = [party]
    elif name == "Purchase Register":
        found.update(from_date=from_date, to_date=to_date)
        if supplier:
            found["supplier"] = supplier
    return found


@frappe.whitelist(methods=["POST"])
def run_report(name: str, from_date=None, to_date=None, filters=None):
    """Runs one of the allowed reports as the caller. Without dates: the fiscal year so far."""
    _signed_in()
    if name not in REPORTS:
        frappe.throw(f"{name} is not one of the reports Omegastar Zero runs.")
    from erpnext.accounts.utils import get_fiscal_year
    from frappe.desk.query_report import run

    company = frappe.defaults.get_user_default("Company") or frappe.db.get_single_value(
        "Global Defaults", "default_company"
    )
    to_date = to_date or frappe.utils.nowdate()
    year = get_fiscal_year(to_date, company=company)
    from_date = from_date or str(year[1])
    extra = frappe.parse_json(filters) if isinstance(filters, str) else dict(filters or {})
    used = report_filters(name, company, year[0], from_date, to_date, extra)
    out = run(name, filters=used, ignore_prepared_report=True)
    result = out.get("result") or []
    if out.get("add_total_row") and result:
        # Frappe's own total row, unlabelled when the first column is a date; Omegastar Zero sums the rows itself.
        result = result[:-1]
    return {
        "columns": out.get("columns") or [],
        "result": result,
        "currency": frappe.db.get_value("Company", company, "default_currency"),
        "filters": used,
    }
