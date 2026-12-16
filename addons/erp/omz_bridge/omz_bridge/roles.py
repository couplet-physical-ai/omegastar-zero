"""Omegastar Zero permissions (`erp:*`) to ERPNext roles."""

import json

import frappe

SERVICE_ROLE = "OMZ Service"
READER_ROLE = "OMZ Reader"
PROTECTED_ROLES = ("Administrator",)
# ERPNext gives its built-in Administrator the placeholder email admin@example.com. When an Omegastar Zero person
# has that email, Administrator gets this one instead, so the person gets a user of their own and sign-in by email
# never lands on Administrator.
ADMINISTRATOR_EMAIL = "administrator@erp.local"

READ = [READER_ROLE]
WRITE = [
    READER_ROLE,
    "Purchase User",
    "Purchase Master Manager",
    "Sales User",
    "Sales Master Manager",
    "Stock User",
    "Item Manager",
    "Accounts User",
]
APPROVE = WRITE + ["Purchase Manager", "Sales Manager", "Accounts Manager"]
ADMIN = sorted(set(APPROVE + ["Stock Manager", "System Manager"]))

DEFAULT_MAP = {
    "erp:read": READ,
    "erp:write": WRITE,
    "erp:approve": sorted(set(APPROVE)),
    "erp:admin": ADMIN,
    "admin": ADMIN,
}

READER_DOCTYPES = [
    "Supplier",
    "Supplier Group",
    "Customer",
    "Customer Group",
    "Item",
    "Item Group",
    "UOM",
    "Warehouse",
    "Company",
    "Account",
    "Cost Center",
    "Mode of Payment",
    "Purchase Order",
    "Purchase Invoice",
    "Sales Invoice",
    "Payment Entry",
]


def role_map() -> dict:
    raw = frappe.conf.get("omz_role_map")
    value = json.loads(raw) if isinstance(raw, str) else raw
    if not isinstance(value, dict) or not value:
        return DEFAULT_MAP
    return {
        key: [role for role in roles if role not in PROTECTED_ROLES]
        for key, roles in value.items()
        if isinstance(roles, list)
    }


def wanted_roles(permissions) -> set:
    rmap = role_map()
    keys = [p for p in (permissions or []) if p in rmap]
    return {r for k in keys for r in rmap[k] if frappe.db.exists("Role", r)}


def managed_roles() -> set:
    return {r for roles in role_map().values() for r in roles}


def apply(user: str, permissions) -> list:
    """Makes the managed roles of `user` exactly those `permissions` map to. No mapped role: refused."""
    wanted = wanted_roles(permissions)
    if not wanted:
        frappe.throw(
            frappe._("Your Omegastar Zero account has no ERP role."),
            frappe.PermissionError,
        )
    doc = frappe.get_doc("User", user)
    have = {r.role for r in doc.roles}
    doc.flags.ignore_permissions = True
    doc.user_type = "System User"
    doc.remove_roles(*sorted((have & managed_roles()) - wanted))
    doc.add_roles(*sorted(wanted - have))
    doc.save(ignore_permissions=True)
    return sorted(wanted)
