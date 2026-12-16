# Server administration API: local root access, domain, certificates and Google sign-in

These endpoints change how the server is reached after setup. They need the `admin` permission, or
local root access. Every change is written to the audit log.

## Local root access

Root on the server machine can call every endpoint as an admin, without signing in. This is how
`sudo omzero server …` and `sudo omzero admin …` work on the server, and how an operator gets back in
after losing every admin account.

- On every start the daemon writes a new random token to `<data_dir>/local-admin.token`
  (`/var/lib/omegastar-zero/local-admin.token` on an installed server), mode `0600`, owned by root.
  A token read before a restart stops working.
- A request sends it as `Authorization: Local <token>`.
- The server accepts it only from a loopback peer (`127.0.0.1` or `::1`). From any other address, or
  with a token that is not the current one, the answer is `401 unauthorized`.
- The caller is the actor `local_root`. It holds every permission, has no person id, and the audit log
  records it with `actor_kind = "local_root"` and a null `actor_id`. Endpoints that need a person
  (your own vault, your own API keys) refuse it.
- During setup it may also call the setup endpoints, like the holder of the setup token.

`omzero` uses it with `--local`, with `OMZ_LOCAL=1`, and on its own when run as root on the server
machine, unless `OMZ_URL` or `OMZ_PROFILE` names another server. It reads the server config
(`OMZ_CONFIG`, else `/etc/omegastar-zero/server.toml`), connects to `https://127.0.0.1:<listen port>`
and pins the certificate the server shows for its addresses, as `omzero status` does.
