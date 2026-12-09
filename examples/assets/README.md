# Assets: a config API

`assets.json` defines a record type for equipment. Creating it makes the table `omz.x_assets`, a REST API at `/api/v1/x/assets`, MCP tools named `x_assets_*` and CLI commands under `omzero x assets`. No code is involved.

## Create it

As someone with `platform:write`, check it first, then create it:

```sh
omzero api POST /api/v1/platform/apis/_validate --data "$(jq '{slug, spec}' assets.json)"
omzero api POST /api/v1/platform/apis --data @assets.json
```

Or paste the `spec` object into **Builder → APIs → New API** with the slug `assets`.

## Use it

```sh
omzero x assets create --data '{"name": "Laptop 14", "kind": "laptop", "serial": "SN-1001"}'
omzero x assets list --status in_stock --sort name
omzero x assets update 0193… --data '{"status": "in_use", "holder": "0193…"}'
omzero x assets query --data '{"where": [{"field": "cost", "op": "gte", "value": 1000}], "sort": "-cost"}'
```

## What the rules do

- `tag` is a `sequence`: the server assigns `AST-0001`, `AST-0002` and so on, and `immutable` keeps it from changing.
- `unique.serial_number`: no two assets share a serial number while it is set.
- `transitions.status`: a new asset starts `in_stock` or `in_use`; `retired` is final, and the other moves are listed.
- `no_delete`: records are never deleted; retire them instead.
