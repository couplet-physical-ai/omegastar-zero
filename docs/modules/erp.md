# ERP

The ERP covers the books: purchase orders, bills, invoices, payments and approvals, plus suppliers, customers, items and reports. The bundled ERPNext 16 server is the engine. People use it through the app's ERP pages, and agents through MCP and `omzero erp`. The ERPNext web interface stays reachable for the rare admin task, behind **Open in ERPNext** links.

![Bills, with a paid bill open](../assets/screens/erp.png)

## How it works

The server runs ERPNext as one service, `omz-erp`, made of MariaDB, two Redis instances and the ERPNext processes (backend, websocket, worker, scheduler and the web front end). Nothing else uses MariaDB. On podman it is one pod on the host's loopback. On K3s it is a Deployment with one replica, the `Recreate` strategy and volume claims for the database and the site files, so only one MariaDB process ever writes a volume.

The image adds the OMZ Bridge app (`addons/erp/omz_bridge`), a small Frappe app under its own licence. It configures the site, runs reports and answers the few questions ERPNext's REST API does not, such as what a supplier is still owed.

Every person who holds an `erp:*` permission gets an ERP user and their own ERP API key on their first call. The daemon keeps the key encrypted and calls the ERP as that person. The books therefore record the real person as the owner, submitter or payer of every document, and ERPNext's own role checks apply. People who open ERPNext sign in through the server's Keycloak.

The ERP sends a webhook when someone submits a purchase order, a bill or an invoice, or a payment. The daemon checks its signature and tells the document's owner when someone else submitted or paid it, as an ERP notice in [Notifications](notifications.md).

## Install

The module is on by default, but there are no books until an admin installs them. Until then `erp.info` answers `404 erp_not_installed`, and the app shows the setup steps instead of the ERP pages.

```sh
omzero erp admin install --data '{"company": {"name": "Calder Works", "abbr": "CW", "currency": "USD", "country": "United States"}}'
omzero erp admin status          # phase, the step an installation is on, health, desk_url
```

Installation runs in the background: it pulls the image, starts the processes, creates the site and the company, and configures sign-in, the role map and the webhooks. `erp.admin_status` follows it. The other admin commands:

| Command | What it does |
|---------|--------------|
| `omzero erp admin disable` / `enable` | Stop the ERP and start it again. The books stay. |
| `omzero erp admin remove` | Remove the processes, the address, the sign-in and everyone's ERP keys. The books stay for a later install. |
| `omzero erp admin reconfigure [--data '{"url": …, "hook_url": …}']` | Save the addresses, then apply the address, sign-in, role map and webhooks to the ERP again. |
| `omzero erp admin logs --process worker --lines 200` | The last lines of one ERP process. |
| `omzero erp admin role map get` / `set` | Which ERPNext roles each `erp:*` permission gives. |
| `omzero erp admin keys list` / `revoke <person>` | Who has an ERP key, and revoking one. |
| `omzero erp admin users sync` | Turn off the ERP users of people who left or were deactivated. |

### Webhooks on K3s

On podman, the ERP sends its webhooks to the daemon's internal listener on the loopback. On K3s the ERP's pods cannot reach that listener, so `hook_url` is required there. Without it the ERP sends no webhooks and nobody gets ERP notices. Set it to the daemon's `/api/v1/erp/hooks` at an address the pods reach, with a certificate they trust:

```sh
omzero erp admin reconfigure --data '{"hook_url": "https://omz.example.com/api/v1/erp/hooks"}'
```

An empty `hook_url` (or `url`) goes back to the default.

## Backups

The ERP backs itself up. `services.backup` with id `erp` has ERPNext dump its MariaDB database and its files, and keeps the archive. `services.restore` puts an archive back, migrates it and issues everyone's ERP key again.

```sh
omzero services backup --id erp
omzero services restore --id erp --data '{"file": "<file from the backup>"}'
```

## Permissions

| Permission | Allows |
|------------|--------|
| `erp:read` | Read everything: lists, documents, reports, comments, links and search. |
| `erp:write` | Draft, change, submit, cancel, receive and pay documents. Comment and link. Act on approvals. |
| `erp:approve` | Act on approvals without `erp:write`. |
| `erp:admin` | The `erp.admin_*` operations, and backups and restores of the ERP. |

No built-in role but `admin` holds an `erp:*` permission. Give people the ERP through a custom role in [Access](access.md), such as a buyer role with `erp:read` and `erp:write`, or an approver role that adds `erp:approve`. Each permission also gives ERPNext roles (the role map), and the books may still refuse an action for the caller's ERPNext role with `403 forbidden`. A person with no `erp:*` permission gets `403` from every ERP operation.

## For agents

Every ERP operation is an MCP tool and a command; see [MCP](../agents/mcp.md#erp) and the [CLI](../agents/cli.md#erp). The wire shapes are in [contract/erp.md](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/contract/erp.md).
