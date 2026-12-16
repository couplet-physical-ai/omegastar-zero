#!/usr/bin/env python3
"""Passkeys, passwords and recovery end to end, against a running server and its Keycloak.

A software authenticator stands in for the person's phone or laptop.
Each step is something a person, an admin or an agent does.
They sign in with a password, add a passkey, sign in with it alone and drop the password.
They rename and delete passkeys, sign in through a desktop-style handoff,
and get back in after an admin reset and with the root recovery command.
run.sh starts it with the environment below.
It prints ok or FAIL per check and exits 1 on any FAIL.
"""

import json
import os
import subprocess
import sys
import time
import tomllib
from urllib.parse import urlparse

import requests
from webauthn import Authenticator, Browser

BASE = os.environ["OMZ_E2E_BASE"].rstrip("/")
ADMIN_EMAIL = os.environ["OMZ_E2E_ADMIN_EMAIL"]
ADMIN_PASSWORD = os.environ["OMZ_E2E_ADMIN_PASSWORD"]
CONFIG = os.environ["OMZ_E2E_CONFIG"]
OMZERO = os.environ.get("OMZERO", "omzero")
RUN = os.environ.get("OMZ_E2E_RUN", str(int(time.time())))
EMAIL = f"ada.{RUN}@example.com"
FIRST_PASSWORD = f"first password {RUN}"
SESSION_COOKIE = "omz_session"

failures = []


def ok(what):
    print(f"  ok    {what}", flush=True)


def fail(what, detail=""):
    failures.append(what)
    print(f"  FAIL  {what}", flush=True)
    if detail:
        print("        " + str(detail)[:600].replace("\n", "\n        "), flush=True)


def expect(what, condition, detail=""):
    if condition:
        ok(what)
    else:
        fail(what, detail)
    return condition


def section(name):
    print(f"\n== {name}", flush=True)


def api(method, path, token=None, body=None):
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    response = requests.request(method, BASE + path, headers=headers, json=body, verify=False, timeout=60)
    try:
        value = response.json()
    except ValueError:
        value = response.text
    return response.status_code, value


def code(value):
    return value.get("error", {}).get("code") if isinstance(value, dict) else None


def login(email, password, new_password=None):
    body = {"email": email, "password": password}
    if new_password:
        body["new_password"] = new_password
    return api("POST", "/api/auth/login", body=body)


def security(token):
    status, value = api("GET", "/api/me/security", token)
    assert status == 200, value
    return value


def labels(token):
    return sorted(p["label"] for p in security(token)["passkeys"])


def session_of(browser):
    return browser.http.cookies.get(SESSION_COOKIE)


def omzero(*args, env=None, check=True):
    full = dict(os.environ, **(env or {}))
    done = subprocess.run([OMZERO, *args], capture_output=True, text=True, env=full, timeout=120, check=False)
    if check and done.returncode != 0:
        raise AssertionError(f"omzero {' '.join(args)}: {done.stderr.strip()}")
    return done


def mcp(token, method, params=None):
    body = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}}
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/json, text/event-stream",
        "Content-Type": "application/json",
    }
    response = requests.post(BASE + "/mcp", headers=headers, json=body, verify=False, timeout=60)
    text = response.text
    if response.headers.get("content-type", "").startswith("text/event-stream"):
        text = next(line[5:] for line in text.splitlines() if line.startswith("data:"))
    answer = json.loads(text)
    assert "result" in answer, answer
    return answer["result"]


def tool(token, name, arguments):
    result = mcp(token, "tools/call", {"name": name, "arguments": arguments})
    content = "".join(part.get("text", "") for part in result.get("content", []))
    if result.get("isError"):
        return None, content
    return json.loads(content) if content else None, content


def passkey_sign_in(authenticator, credential, return_to="/home"):
    """Signs in from the app's sign-in page in a fresh browser; returns the browser and the session."""
    browser = Browser()
    browser.open(f"{BASE}/api/auth/passkey/start?return={return_to}")
    if not browser.has_form("webauth"):
        raise AssertionError(f"no passkey sign-in on {browser.page.url}: {browser.title()}")
    browser.sign_in_with_passkey(authenticator, credential)
    if urlparse(browser.page.url).path != return_to:
        raise AssertionError(f"landed on {browser.page.url}: {browser.title()}")
    return browser, session_of(browser)


def add_passkey(token, authenticator, label, browser=None, password=None):
    """Adds a passkey through Keycloak's registration action, signing in there first when asked."""
    status, answer = api("POST", "/api/me/passkeys/register", token, {"return": "/settings/security"})
    assert status == 200, answer
    browser = browser or Browser()
    browser.open(answer["url"])
    if browser.has_form("webauth") and not browser.has_form("register"):
        if password:
            browser.sign_in_with_password(EMAIL, password)
        else:
            browser.sign_in_with_passkey(authenticator, authenticator.credentials[-1])
    browser.register_passkey(authenticator, label)
    return browser


def setup():
    section("setup")
    status, providers = api("GET", "/api/auth/providers")
    expect("passkeys are offered with a domain", status == 200 and providers.get("passkey") is True, providers)
    status, admin = login(ADMIN_EMAIL, ADMIN_PASSWORD)
    assert status == 200, admin
    person = {"name": f"Ada Passkey {RUN}", "email": EMAIL, "password": FIRST_PASSWORD, "roles": ["member"]}
    status, created = api("POST", "/api/v1/people", admin["session"], person)
    assert status in (200, 201), created
    ok(f"the admin adds {EMAIL} with a password")
    return admin["session"], created["id"]


def password_then_passkey(authenticator):
    section("password sign-in, then a passkey")
    status, signed_in = login(EMAIL, FIRST_PASSWORD)
    assert status == 200, signed_in
    session = signed_in["session"]
    first = security(session)
    expect(
        "a new account has a password and no passkeys yet",
        first["password"] is True and first["passkeys"] == [] and first["passkeys_available"] is True,
        first,
    )
    browser = add_passkey(session, authenticator, "Laptop", password=FIRST_PASSWORD)
    expect(
        "registration returns to the app with passkey=added",
        browser.page.url == f"{BASE}/settings/security?passkey=added",
        browser.page.url,
    )
    expect("the passkey is listed with its label", labels(session) == ["Laptop"], security(session))
    status, _ = api("POST", "/api/auth/logout", session)
    expect("sign out ends the session", status == 204 and api("GET", "/api/me", session)[0] == 401)


def passkey_only(authenticator):
    section("passkey only")
    browser, session = passkey_sign_in(authenticator, authenticator.credentials[0])
    status, me = api("GET", "/api/me", session)
    expect("a fresh browser signs in with the passkey alone", status == 200 and me["email"] == EMAIL, me)
    status, _ = api("DELETE", "/api/me/password", session)
    expect("the password is removed", status == 204 and security(session)["password"] is False)
    status, answer = login(EMAIL, FIRST_PASSWORD)
    expect("password sign-in now fails", status == 401 and code(answer) == "invalid_credentials", answer)
    _, again = passkey_sign_in(authenticator, authenticator.credentials[0])
    expect("the passkey still signs in", api("GET", "/api/me", again)[0] == 200)
    return browser, again


def rename_and_delete(authenticator, browser, session):
    section("rename and delete")
    only = security(session)["passkeys"][0]
    status, renamed = api("PATCH", f"/api/me/passkeys/{only['id']}", session, {"label": "Work laptop"})
    expect("rename a passkey", status == 200 and renamed["label"] == "Work laptop", renamed)
    status, answer = api("DELETE", f"/api/me/passkeys/{only['id']}", session)
    expect("the only way in cannot be deleted", status == 409 and code(answer) == "last_credential", answer)
    add_passkey(session, authenticator, "Phone", browser=browser)
    expect("a second passkey is added", labels(session) == ["Phone", "Work laptop"], security(session))
    status, page = api("GET", "/api/me/passkeys?limit=1", session)
    cursor = page.get("next_cursor") if isinstance(page, dict) else None
    status_next, rest = api("GET", f"/api/me/passkeys?limit=1&cursor={cursor}", session)
    expect(
        "passkeys page one at a time",
        status == 200
        and len(page["items"]) == 1
        and cursor
        and status_next == 200
        and len(rest["items"]) == 1
        and rest["items"][0]["id"] != page["items"][0]["id"],
        [page, rest],
    )
    status, _ = api("DELETE", f"/api/me/passkeys/{only['id']}", session)
    expect("with two, one can go", status == 204 and labels(session) == ["Phone"], security(session))
    return authenticator.credentials[-1]


def handoff(authenticator, credential):
    section("handoff to the system browser")
    status, started = api("POST", "/api/auth/handoff", body={"method": "passkey"})
    assert status == 201, started
    claim = f"/api/auth/handoff/{started['id']}/claim"
    status, waiting = api("POST", claim, body={"poll_token": started["poll_token"]})
    expect("the app waits while the browser works", status == 202 and waiting == {"status": "pending"}, waiting)
    status, _ = api("POST", claim, body={"poll_token": "wrong"})
    expect("a wrong poll token claims nothing", status in (404, 410), status)
    browser = Browser()
    browser.open(started["url"])
    browser.sign_in_with_passkey(authenticator, credential)
    expect("the browser says to return to the app", "Return to the app" in browser.text(), browser.title())
    status, answer = api("POST", claim, body={"poll_token": started["poll_token"]})
    expect("the app claims the session", status == 200 and answer["user"]["email"] == EMAIL, answer)
    status, answer = api("POST", claim, body={"poll_token": started["poll_token"]})
    expect("a handoff is claimed once", status == 404, answer)

    cli = subprocess.Popen(
        [OMZERO, "login", BASE, "--passkey", "--yes", "--profile", "ada"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    url = None
    seen = []
    for line in cli.stderr:
        seen.append(line)
        if line.strip().startswith(BASE + "/api/auth/handoff/"):
            url = line.strip()
            break
    if not expect("omzero login --passkey prints the link it opens", url is not None, "".join(seen)):
        cli.kill()
        return
    browser = Browser()
    browser.open(url)
    browser.sign_in_with_passkey(authenticator, credential)
    out, err = cli.communicate(timeout=60)
    expect("omzero login --passkey saves a profile", cli.returncode == 0 and "Signed in" in out, err)


def cli_pass():
    section("agent pass: the CLI")
    env = {"OMZ_PROFILE": "ada"}
    shown = json.loads(omzero("--json", "account", "show", env=env).stdout)
    expect("omzero account show", shown["password"] is False and len(shown["passkeys"]) == 1, shown)
    listed = json.loads(omzero("--json", "account", "passkeys", "list", env=env).stdout)
    only = listed["items"][0]
    expect("omzero account passkeys list", only["label"] == "Phone", listed)
    generated = json.loads(omzero("me", "passkeys-list", "--limit", "1", "--json", env=env).stdout)
    expect("the generated command me passkeys-list pages", len(generated["items"]) == 1, generated)
    renamed = json.loads(omzero("--json", "account", "passkeys", "rename", only["id"], "Phone (CLI)", env=env).stdout)
    expect("omzero account passkeys rename", renamed["label"] == "Phone (CLI)", renamed)
    refused = omzero("account", "passkeys", "delete", only["id"], env=env, check=False)
    expect(
        "omzero account passkeys delete refuses the last way in",
        refused.returncode == 1 and "last_credential" in refused.stderr,
        refused.stderr,
    )
    chosen = f"set from the cli {RUN}"
    set_first = omzero("account", "password", "--new", chosen, env=env, check=False)
    expect(
        "omzero account password sets a first password with the profile's session",
        set_first.returncode == 0 and "Password set." in set_first.stdout,
        set_first.stderr,
    )
    expect("the password from the CLI signs in", login(EMAIL, chosen)[0] == 200)
    removed = omzero("account", "password", "--remove", env=env, check=False)
    expect(
        "omzero account password --remove goes back to passkeys only",
        removed.returncode == 0 and login(EMAIL, chosen)[0] == 401,
        removed.stderr,
    )


def mcp_pass(admin_session, person):
    section("agent pass: MCP")
    ada_key = ada_api_key()
    tools = {t["name"]: t for t in mcp(ada_key, "tools/list")["tools"]}
    hints = {
        name: tools.get(name, {}).get("annotations", {})
        for name in (
            "me_security",
            "me_passkeys_list",
            "me_passkey_rename",
            "me_passkey_delete",
            "me_password_set",
            "me_password_remove",
            "access_user_password_reset",
            "access_user_passkeys_clear",
        )
    }
    expect(
        "MCP lists the passkey and password tools with read-only and destructive hints",
        hints["me_security"].get("readOnlyHint") is True
        and hints["me_passkeys_list"].get("readOnlyHint") is True
        and hints["me_passkey_delete"].get("destructiveHint") is True
        and hints["me_password_set"].get("destructiveHint") is True
        and hints["me_password_remove"].get("destructiveHint") is True
        and hints["access_user_password_reset"].get("destructiveHint") is True
        and hints["access_user_passkeys_clear"].get("destructiveHint") is True
        and hints["me_passkey_rename"].get("readOnlyHint") is False,
        hints,
    )
    page, raw = tool(ada_key, "me_passkeys_list", {"limit": 1})
    expect("me_passkeys_list answers a page", page is not None and len(page["items"]) == 1, raw)
    passkey = page["items"][0]["id"] if page else ""
    renamed, raw = tool(ada_key, "me_passkey_rename", {"id": passkey, "body": {"label": "Phone (agent)"}})
    expect("me_passkey_rename", renamed is not None and renamed["label"] == "Phone (agent)", raw)
    gone, raw = tool(ada_key, "me_passkey_delete", {"id": passkey})
    expect("me_passkey_delete refuses the last way in", gone is None and "last_credential" in raw, raw)
    set_first, raw = tool(ada_key, "me_password_set", {"body": {"new": f"from an agent {RUN}"}})
    expect(
        "an API key cannot give a passkey-only account a password",
        set_first is None and "session_required" in raw,
        raw,
    )
    status, admin_key = api("POST", "/api/keys", admin_session, {"name": f"e2e admin {RUN}"})
    assert status == 201, admin_key
    seen, raw = tool(admin_key["token"], "access_user_security", {"id": person})
    expect("an admin agent reads how someone signs in", seen is not None and seen["password"] is False, raw)
    return admin_key["token"]


def ada_api_key():
    profiles = os.path.join(os.environ["XDG_CONFIG_HOME"], "omegastar-zero", "profiles.toml")
    with open(profiles, "rb") as handle:
        return tomllib.load(handle)["profiles"]["ada"]["api_key"]


def admin_reset(admin_key, person, authenticator, credential):
    section("admin reset")
    answer, raw = tool(admin_key, "access_user_password_reset", {"id": person, "body": {"temporary": True}})
    expect("an admin agent resets the password", answer is not None and answer["temporary"] is True, raw)
    temporary = answer["password"] if answer else ""
    status, refused = login(EMAIL, temporary)
    expect(
        "the temporary password asks for a new one",
        status == 403 and code(refused) == "password_change_required",
        refused,
    )
    chosen = f"chosen by ada {RUN}"
    status, signed_in = login(EMAIL, temporary, new_password=chosen)
    expect("choosing a new password signs in", status == 200, signed_in)
    session = signed_in.get("session") if isinstance(signed_in, dict) else None
    now = security(session)
    expect(
        "the password is permanent and the passkey stays",
        now["password"] is True and now["password_temporary"] is False and len(now["passkeys"]) == 1,
        now,
    )
    _, again = passkey_sign_in(authenticator, credential)
    expect("the passkey still signs in after the reset", api("GET", "/api/me", again)[0] == 200)


def recovery_cli():
    section("recovery on the server")
    env = {"OMZ_CONFIG": CONFIG}
    reset = omzero("--local", "admin", "reset-password", EMAIL, env=env)
    line = next((l for l in reset.stdout.splitlines() if l.startswith("Temporary password for")), "")
    temporary = line.rsplit(": ", 1)[-1]
    expect("omzero admin reset-password prints a temporary password", bool(temporary), reset.stdout)
    signed_in = omzero(
        "login",
        BASE,
        "--yes",
        "--email",
        EMAIL,
        "--password",
        temporary,
        "--new-password",
        f"recovered {RUN}",
        "--profile",
        "ada-recovered",
        check=False,
    )
    expect(
        "omzero login replaces the temporary password",
        signed_in.returncode == 0 and "temporary" in signed_in.stderr,
        signed_in.stderr,
    )
    status, _ = login(EMAIL, f"recovered {RUN}")
    expect("the new password works", status == 200)
    cleared = omzero("--local", "admin", "clear-passkeys", EMAIL, env=env)
    expect("omzero admin clear-passkeys", cleared.stdout.strip() == f"Removed 1 passkeys of {EMAIL}.", cleared.stdout)


def main():
    admin_session, person = setup()
    authenticator = Authenticator(origin=BASE)
    try:
        password_then_passkey(authenticator)
        browser, session = passkey_only(authenticator)
        credential = rename_and_delete(authenticator, browser, session)
        handoff(authenticator, credential)
        cli_pass()
        admin_key = mcp_pass(admin_session, person)
        admin_reset(admin_key, person, authenticator, credential)
        recovery_cli()
    except (AssertionError, KeyError, StopIteration, requests.RequestException, subprocess.SubprocessError) as error:
        fail("the run stopped", repr(error))
    print()
    if failures:
        print(f"FAIL: {len(failures)} checks failed")
        return 1
    print("PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
