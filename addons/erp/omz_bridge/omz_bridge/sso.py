"""Sign-in through Omegastar Zero: the `omz_roles` claim decides the person's ERPNext roles at every login."""

import frappe

from omz_bridge import roles

PROVIDER = "omz"


def sync_roles(user: str, provider: str, claims: dict):
    if provider != PROVIDER:
        return
    try:
        roles.apply(user, claims.get("omz_roles") or [])
    except frappe.PermissionError:
        frappe.db.rollback()
        raise
