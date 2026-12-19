# Passkeys end to end

`run.sh` checks passkeys, passwords and recovery against a real Keycloak, with a software authenticator in place of a phone or a laptop. It starts `omzero serve` from this checkout at `https://localhost:37443` on a new database and a Keycloak realm of its own, and removes both when it ends. WebAuthn accepts `localhost` as a relying party, so no domain or certificate is needed.

The authenticator in `webauthn.py` makes ES256 passkeys and answers the challenges on Keycloak's own sign-in and registration pages, posting what the theme's script would post after `navigator.credentials.create()` and `.get()`. Keycloak checks the attestation, the signature, the origin and the counter as it would for a browser.

## What it checks

1. A member signs in with a password, adds a passkey through the app (Keycloak's registration action) and signs out.
2. A fresh browser signs in with the passkey alone, from `/api/auth/passkey/start`.
3. The member removes the password; password sign-in fails and the passkey still works.
4. Renaming a passkey, paging the list, and deleting: the last way in is refused with `last_credential`, and with a second passkey one can go.
5. The desktop-style handoff: create, poll while pending, finish in a separate browser, claim once. Then `omzero login --passkey`, which prints the link and waits for the claim.
6. An agent pass with the CLI: `omzero account …` and the generated `omzero me passkeys-list`. Then the same with MCP: `me_passkeys_list`, `me_passkey_rename`, `me_passkey_delete`, `access_user_security`, and the read-only and destructive hints of every tool here.
7. An admin agent resets the password with `access_user_password_reset`; the temporary password asks for a new one at sign-in, and the passkey stays.
8. Recovery on the server: `omzero --local admin reset-password` and `omzero login --new-password`, then `omzero --local admin clear-passkeys`.

## Run it

You need native PostgreSQL that may create databases, and Keycloak 26.8 started like the bundled one (`KC_HTTP_RELATIVE_PATH=/kc`, `KC_PROXY_HEADERS=xforwarded`, `KC_HOSTNAME_STRICT=false`). The script also uses [Bun](https://bun.sh) 1.4.3, `curl`, `jq`, `openssl`, `psql`, and Python 3.11 or later with `requests` and `cryptography`.

```sh
OMZ_E2E_DATABASE_URL=postgres://omz:secret@127.0.0.1:5432/postgres \
OMZ_E2E_KEYCLOAK_URL=http://127.0.0.1:8180/kc \
OMZ_E2E_KEYCLOAK_ADMIN_PASSWORD=… \
tests/e2e/passkey/run.sh
```

Without those Python packages, run it under `uv run --with requests --with cryptography tests/e2e/passkey/run.sh`.

| Variable | Meaning | Default |
|----------|---------|---------|
| `OMZ_E2E_DATABASE_URL` | PostgreSQL URL that may create and drop databases | `OMZ_TEST_DATABASE_URL` |
| `OMZ_E2E_KEYCLOAK_URL` | Keycloak, with its `/kc` path | required |
| `OMZ_E2E_KEYCLOAK_ADMIN_USER` | Keycloak admin | `admin` |
| `OMZ_E2E_KEYCLOAK_ADMIN_PASSWORD` | Keycloak admin password | required |
| `OMZ_E2E_PORT` | Port of the server on `localhost` | `37443` |
| `OMZ_E2E_STATE` | Where the run keeps its config, profiles and server log | `tests/e2e/passkey/.state` |
| `OMZ_E2E_KEEP` | Keep the database and the realm afterwards | removed |
| `OMZERO` | A built `omzero` binary | built from this checkout with `server/build/compile.ts` |

It prints `ok` or `FAIL` per check and `PASS` at the end, and exits 1 when a check fails.
