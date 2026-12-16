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


def _ensure_user(email: str, full_name: str) -> str:
    if frappe.db.exists("User", email):
        return email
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
    if not frappe.db.exists("User", email):
        return {"user": email, "revoked": False}
    _refuse_protected(email)
    doc = frappe.get_doc("User", email)
    doc.api_secret = frappe.generate_hash(length=32)
    doc.flags.ignore_permissions = True
    doc.save(ignore_permissions=True)
    return {"user": email, "revoked": True}


@frappe.whitelist(methods=["POST"])
def set_enabled(email: str, enabled=1):
    """Turns the person's user on or off; off also revokes their key."""
    _require_service()
    if not frappe.db.exists("User", email):
        return {"user": email, "enabled": None}
    _refuse_protected(email)
    doc = frappe.get_doc("User", email)
    doc.enabled = 1 if frappe.utils.cint(enabled) else 0
    if not doc.enabled:
        doc.api_secret = frappe.generate_hash(length=32)
    doc.flags.ignore_permissions = True
    doc.save(ignore_permissions=True)
    return {"user": email, "enabled": bool(doc.enabled)}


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


@frappe.whitelist(methods=["GET", "POST"])
def info():
    """The caller's user and roles, and the default company with its currency."""
    _signed_in()
    company = frappe.defaults.get_user_default("Company") or frappe.db.get_single_value(
        "Global Defaults", "default_company"
    )
    currency = frappe.db.get_value("Company", company, "default_currency") if company else None
    return {
        "user": frappe.session.user,
        "full_name": frappe.utils.get_fullname(frappe.session.user),
        "roles": sorted(r for r in frappe.get_roles() if r not in ("All", "Guest")),
        "company": company,
        "currency": currency,
    }


@frappe.whitelist(methods=["POST"])
def submit(doctype: str, name: str):
    """Submits a draft; ERPNext checks the caller may."""
    _signed_in()
    doc = frappe.get_doc(doctype, name)
    doc.submit()
    return doc.as_dict(convert_dates_to_str=True)


@frappe.whitelist(methods=["POST"])
def bill_from_po(name: str):
    """A draft bill (Purchase Invoice) with the lines of a submitted purchase order."""
    _signed_in()
    from erpnext.buying.doctype.purchase_order.purchase_order import make_purchase_invoice

    doc = make_purchase_invoice(name)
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


def _payment(dt: str, dn: str, amount=None, mode_of_payment=None, reference_no=None, reference_date=None, submit=True):
    from erpnext.accounts.doctype.payment_entry.payment_entry import get_payment_entry

    amount = frappe.utils.flt(amount) if amount not in (None, "") else None
    pe = get_payment_entry(dt, dn, party_amount=amount)
    if mode_of_payment:
        pe.mode_of_payment = mode_of_payment
    pe.reference_no = reference_no or dn
    pe.reference_date = reference_date or frappe.utils.nowdate()
    pe.insert()
    if frappe.utils.cint(submit):
        pe.submit()
    return pe.as_dict(convert_dates_to_str=True)


@frappe.whitelist(methods=["POST"])
def pay_bill(name: str, amount=None, mode_of_payment=None, reference_no=None, reference_date=None, submit=1):
    """Pays a submitted bill, in full when `amount` is absent."""
    _signed_in()
    return _payment("Purchase Invoice", name, amount, mode_of_payment, reference_no, reference_date, submit)


@frappe.whitelist(methods=["POST"])
def receive_payment(name: str, amount=None, mode_of_payment=None, reference_no=None, reference_date=None, submit=1):
    """Records a customer's payment of a submitted invoice, in full when `amount` is absent."""
    _signed_in()
    return _payment("Sales Invoice", name, amount, mode_of_payment, reference_no, reference_date, submit)


APPROVABLE = ("Purchase Order", "Purchase Invoice", "Sales Invoice")


def _workflow(doctype: str):
    from frappe.model.workflow import get_workflow_name

    return get_workflow_name(doctype)


@frappe.whitelist(methods=["GET", "POST"])
def approvals(limit=50, after=None):
    """Drafts the caller can approve, newest first: by workflow state when the doctype has a workflow,
    else every draft the caller may submit. `after` is the last `[doctype, name]` of the previous page."""
    _signed_in()
    from frappe.model.workflow import get_transitions

    limit = max(1, min(frappe.utils.cint(limit) or 50, 200))
    found = []
    for doctype in APPROVABLE:
        if not frappe.has_permission(doctype, "read"):
            continue
        workflow = _workflow(doctype)
        if not workflow and not frappe.has_permission(doctype, "submit"):
            continue
        rows = frappe.get_list(
            doctype,
            filters={"docstatus": 0},
            fields=["name", "modified", "owner"],
            order_by="modified desc",
            limit_page_length=500,
        )
        for row in rows:
            actions = ["approve", "reject"]
            if workflow:
                transitions = get_transitions(frappe.get_doc(doctype, row.name))
                actions = sorted({t.action for t in transitions})
                if not actions:
                    continue
            found.append(
                {
                    "doctype": doctype,
                    "name": row.name,
                    "modified": str(row.modified),
                    "owner": row.owner,
                    "actions": actions,
                }
            )
    found.sort(key=lambda row: (row["modified"], row["doctype"], row["name"]), reverse=True)
    if after:
        marker = json.loads(after) if isinstance(after, str) else after
        keys = [(r["doctype"], r["name"]) for r in found]
        try:
            found = found[keys.index(tuple(marker)) + 1 :]
        except ValueError:
            found = []
    return {"items": found[:limit], "more": len(found) > limit}


@frappe.whitelist(methods=["POST"])
def act(doctype: str, name: str, action: str, reason=None):
    """Approves or rejects a draft: the workflow action when the doctype has one, else submit or a comment."""
    _signed_in()
    if doctype not in APPROVABLE:
        frappe.throw(f"{doctype} has no approvals.")
    doc = frappe.get_doc(doctype, name)
    if _workflow(doctype):
        from frappe.model.workflow import apply_workflow

        doc = apply_workflow(doc, action)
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
    return doc.as_dict(convert_dates_to_str=True)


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
