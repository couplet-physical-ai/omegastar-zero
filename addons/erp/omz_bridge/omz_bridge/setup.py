"""What Omegastar Zero configures on the site: company, sign-in, role map, its service account and webhooks.

Run as `bench --site <site> execute omz_bridge.setup.configure --kwargs '{"config": {...}}'`; every step can run again.
"""

import datetime
import json
import os

import frappe
from frappe.installer import update_site_config

from omz_bridge import roles, sso

SERVICE_USER = "omz-service@erp.local"
HOOK_PREFIX = "omz-"
PARTY = {
    "Purchase Order": "supplier",
    "Purchase Invoice": "supplier",
    "Sales Invoice": "customer",
    "Payment Entry": "party",
}
TOTAL = {
    "Purchase Order": "grand_total",
    "Purchase Invoice": "grand_total",
    "Sales Invoice": "grand_total",
    "Payment Entry": "paid_amount",
}
HOOKS = [
    ("po-submitted", "erp.po.submitted", "Purchase Order", "on_submit"),
    ("bill-submitted", "erp.bill.submitted", "Purchase Invoice", "on_submit"),
    ("bill-paid", "erp.bill.paid", "Payment Entry", "on_submit"),
    ("invoice-submitted", "erp.invoice.submitted", "Sales Invoice", "on_submit"),
]


def after_install():
    for name, desk in ((roles.SERVICE_ROLE, 0), (roles.READER_ROLE, 1)):
        if not frappe.db.exists("Role", name):
            frappe.get_doc({"doctype": "Role", "role_name": name, "desk_access": desk}).insert(
                ignore_permissions=True
            )
    _reader_permissions()


def _reader_permissions():
    from frappe.permissions import add_permission, update_permission_property

    for doctype in roles.READER_DOCTYPES:
        if not frappe.db.exists("DocType", doctype):
            continue
        for role in (roles.READER_ROLE, roles.SERVICE_ROLE):
            if not frappe.db.exists("Custom DocPerm", {"parent": doctype, "role": role, "permlevel": 0}):
                add_permission(doctype, role, 0)
            for ptype in ("read", "report", "print", "export"):
                update_permission_property(doctype, role, 0, ptype, 1, validate=False)


def _free_admin_email(email: str):
    """The setup wizard makes the admin a user by email; Administrator must not hold that email already."""
    if email and frappe.db.get_value("User", "Administrator", "email") == email:
        frappe.db.set_value("User", "Administrator", "email", roles.ADMINISTRATOR_EMAIL, update_modified=False)


def _complete_setup(company: dict, admin: dict) -> bool:
    if frappe.db.get_single_value("System Settings", "setup_complete"):
        return False
    _free_admin_email(admin.get("email") or "")
    from frappe.desk.page.setup_wizard.setup_wizard import setup_complete

    year = datetime.date.today().year
    setup_complete(
        {
            "language": "English",
            "country": company.get("country") or "United States",
            "timezone": company.get("timezone") or "UTC",
            "currency": company.get("currency") or "USD",
            "full_name": admin.get("name") or "Administrator",
            "email": admin.get("email") or "",
            "company_name": company["name"],
            "company_abbr": company.get("abbr") or _abbr(company["name"]),
            "chart_of_accounts": "Standard",
            "fy_start_date": f"{year}-01-01",
            "fy_end_date": f"{year}-12-31",
            "setup_demo": 0,
            "enable_telemetry": 0,
        }
    )
    return True


def _abbr(name: str) -> str:
    letters = "".join(word[0] for word in name.split() if word)
    return (letters or name[:3]).upper()[:5]


def _social_login(cfg: dict | None):
    if frappe.db.exists("Social Login Key", sso.PROVIDER):
        frappe.delete_doc("Social Login Key", sso.PROVIDER, force=True, ignore_permissions=True)
    if not cfg:
        return
    frappe.get_doc(
        {
            "doctype": "Social Login Key",
            "provider_name": sso.PROVIDER,
            "social_login_provider": "Custom",
            "enable_social_login": 1,
            "custom_base_url": 1,
            "client_id": cfg["client_id"],
            "client_secret": cfg["client_secret"],
            "base_url": cfg["base_url"],
            "authorize_url": cfg["authorize_url"],
            "access_token_url": "/token",
            "api_endpoint": "/userinfo",
            "redirect_url": f"/api/method/frappe.integrations.oauth2_logins.custom/{sso.PROVIDER}",
            "auth_url_data": json.dumps({"response_type": "code", "scope": "openid email profile"}),
            "user_id_property": "sub",
            "sign_ups": "Allow",
            "icon": "",
        }
    ).insert(ignore_permissions=True)
    frappe.db.set_value("Social Login Key", sso.PROVIDER, "provider_name", cfg.get("label") or "Omegastar Zero")


def _service_key() -> str:
    if not frappe.db.exists("User", SERVICE_USER):
        doc = frappe.get_doc(
            {
                "doctype": "User",
                "email": SERVICE_USER,
                "first_name": "Omegastar Zero",
                "last_name": "Service",
                "user_type": "System User",
                "send_welcome_email": 0,
            }
        )
        doc.insert(ignore_permissions=True)
    doc = frappe.get_doc("User", SERVICE_USER)
    doc.flags.ignore_permissions = True
    doc.remove_roles(*[r.role for r in doc.roles if r.role != roles.SERVICE_ROLE])
    doc.add_roles(roles.SERVICE_ROLE, roles.READER_ROLE)
    doc = frappe.get_doc("User", SERVICE_USER)
    secret = frappe.generate_hash(length=20)
    doc.api_key = doc.api_key or frappe.generate_hash(length=15)
    doc.api_secret = secret
    doc.save(ignore_permissions=True)
    return f"{doc.api_key}:{secret}"


def _hook_json(event: str, doctype: str) -> str:
    party = PARTY[doctype]
    total = TOTAL[doctype]
    fields = [
        f'"event": "{event}"',
        '"doctype": {{ doc.doctype | tojson }}',
        '"name": {{ doc.name | tojson }}',
        '"owner": {{ doc.owner | tojson }}',
        '"modified_by": {{ doc.modified_by | tojson }}',
        f'"party": {{{{ doc.{party} | tojson }}}}',
        f'"total": {{{{ doc.{total} | tojson }}}}',
        '"currency": {{ (doc.currency or doc.paid_from_account_currency) | tojson }}',
        '"status": {{ doc.status | tojson }}',
    ]
    if doctype == "Payment Entry":
        fields.append(
            '"references": [{% for r in doc.references %}{"doctype": {{ r.reference_doctype | tojson }}, '
            '"name": {{ r.reference_name | tojson }}}{% if not loop.last %}, {% endif %}{% endfor %}]'
        )
    return "{" + ", ".join(fields) + "}"


def _webhooks(cfg: dict | None):
    wanted = {HOOK_PREFIX + slug for slug, *_ in HOOKS} if cfg else set()
    for name in frappe.get_all("Webhook", filters={"name": ["like", HOOK_PREFIX + "%"]}, pluck="name"):
        frappe.delete_doc("Webhook", name, force=True, ignore_permissions=True)
    if not cfg:
        return
    for slug, event, doctype, docevent in HOOKS:
        frappe.get_doc(
            {
                "doctype": "Webhook",
                "__newname": HOOK_PREFIX + slug,
                "webhook_doctype": doctype,
                "webhook_docevent": docevent,
                "request_url": cfg["url"],
                "request_method": "POST",
                "request_structure": "JSON",
                "enable_security": 1,
                "webhook_secret": cfg["secret"],
                "timeout": 10,
                "webhook_json": _hook_json(event, doctype),
            }
        ).insert(ignore_permissions=True)
    return sorted(wanted)


def configure(config):
    cfg = json.loads(config) if isinstance(config, str) else config
    after_install()
    if cfg.get("host_name"):
        update_site_config("host_name", cfg["host_name"])
    update_site_config("omz_role_map", cfg.get("role_map") or roles.DEFAULT_MAP)
    completed = _complete_setup(cfg["company"], cfg.get("admin") or {})
    frappe.db.commit()
    _social_login(cfg.get("sso"))
    hooks = _webhooks(cfg.get("hooks"))
    key = _service_key() if cfg.get("issue_service_key", True) else None
    frappe.db.commit()
    company = frappe.db.get_single_value("Global Defaults", "default_company")
    return {
        "setup_completed_now": completed,
        "company": company,
        "currency": frappe.db.get_value("Company", company, "default_currency") if company else None,
        "service_key": key,
        "webhooks": hooks or [],
    }


def configure_file(path: str, out: str):
    """`configure` with its input read from `path`, which holds secrets and is removed; the result goes to `out`."""
    try:
        with open(path, encoding="utf-8") as handle:
            config = json.load(handle)
    finally:
        if os.path.exists(path):
            os.remove(path)
    result = configure(config)
    tmp = f"{out}.tmp"
    with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as handle:
        json.dump(result, handle)
    os.replace(tmp, out)
    return {"written": out}


def set_host_name(host_name: str):
    update_site_config("host_name", host_name)
    return {"host_name": host_name}


def set_role_map(role_map):
    value = json.loads(role_map) if isinstance(role_map, str) else role_map
    update_site_config("omz_role_map", value)
    return {"role_map": roles.role_map()}


def get_role_map():
    return {"role_map": roles.role_map()}
