# Config API (no code)

A config API is a record type defined by a JSON spec. Saving the spec creates a PostgreSQL table, `omz.x_<slug>`, and a REST API at `/api/v1/x/<slug>` with list, get, create, update, delete, query and batch. The API shows up in `/api/openapi.json` at once, so agents get MCP tools and CLI commands for it, and the Builder can show its records in tables and forms.

## 1. Write the spec

Start from the scaffolder, or write the file by hand:

```sh
node packages/create-module/bin/create-module.mjs assets --kind config
```

The file holds the slug, a note for the revision history, and the spec:

```json
{
  "slug": "assets",
  "note": "First version",
  "spec": {
    "title": "Assets",
    "description": "Equipment the team owns.",
    "fields": {
      "tag": { "type": "string", "sequence": { "format": "AST-{n}", "pad": 4 } },
      "name": { "type": "string", "max": 200, "required": true },
      "kind": { "type": "enum", "values": ["laptop", "monitor", "phone", "other"], "required": true },
      "status": { "type": "enum", "values": ["in_stock", "in_use", "retired"], "default": "in_stock", "required": true },
      "holder": { "type": "person" },
      "serial": { "type": "string", "max": 100 },
      "purchased": { "type": "date" },
      "cost": { "type": "number", "min": 0 }
    },
    "title_field": "name",
    "search": ["name", "serial"],
    "rules": {
      "unique": [{ "name": "serial_number", "fields": ["serial"] }],
      "immutable": ["tag"],
      "transitions": {
        "status": {
          "initial": ["in_stock", "in_use"],
          "allowed": { "in_stock": ["in_use", "retired"], "in_use": ["in_stock", "retired"] }
        }
      },
      "no_delete": true
    }
  }
}
```

The full example is [`examples/assets/assets.json`](https://github.com/couplet-physical-ai/omegastar-zero/tree/main/examples/assets).

### The slug

`^[a-z][a-z0-9-]{0,29}$`. It names the URL (`/api/v1/x/assets`), the table (`omz.x_assets`, dashes become underscores), the permissions (`x.assets:read`, `x.assets:write`) and the operations (`x.assets.list`). It cannot change later.

### The spec

| Key | Meaning |
|-----|---------|
| `title` | Shown in the Builder and in the API description. 1 to 200 characters. |
| `description` | Optional. Shown to people and agents. |
| `fields` | 1 to 100 fields. Each name matches `^[a-z][a-z0-9_]{0,39}$` and is also its column name. |
| `title_field` | The field shown as a record's title. |
| `search` | The `string`, `text` or `enum` fields that `q` searches; all of them when left out. |
| `rules` | Integrity rules the server checks on every write. |

Unknown keys are rejected, so a typo is an error instead of a silent no-op.

### Field types

| `type` | Stored as | Options |
|--------|-----------|---------|
| `string` | text | `max` length; `sequence` for server-assigned numbers |
| `text` | text | `max` length |
| `integer` | bigint | `min`, `max` |
| `number` | double precision | `min`, `max` |
| `boolean` | boolean | |
| `date` | date, `YYYY-MM-DD` | |
| `datetime` | timestamptz, RFC 3339 | |
| `enum` | text | `values`, the allowed strings |
| `ref` | uuid | `to`, the slug of another config API whose record id it holds |
| `person` | uuid | the id of a person |
| `json` | jsonb | |
| `array` | jsonb | `items`, the type of each item, such as `{"type": "string"}` |

A `string` takes any text; there is no URL or pattern check. A page that shows a stored link checks it is `http:` or `https:` before it makes an `href`, since the CLI and agents can store anything, `javascript:` links included.

Every field may also have:

| Key | Meaning |
|-----|---------|
| `title`, `description` | Labels for people and agents. |
| `required` | The value may not be null. |
| `default` | Used on create when the field is left out: a literal, or `$actor` (the caller, for `person`), `$now` (`datetime`), `$today` (`date`). |
| `from` | Renames the stored field with that name instead of adding a new one. See [Change a spec](#change-a-spec). |

A `sequence` is `{"format": "AST-{n}", "pad": 4, "start": 1}`: the server fills the field on create with the next number, zero-padded to `pad` digits, at `{n}`. Clients never send it.

Every table also has `id`, `created_at`, `updated_at`, `created_by` and `updated_by`, set by the server.

### Rules

| Rule | Meaning |
|------|---------|
| `unique` | A list of `{name, fields}`: no two records may share the values of those 1 to 4 fields while all of them are set. A violation is `409`. |
| `immutable` | Fields that never change once set. |
| `transitions` | Per `enum` field: `initial`, the values a new record may start with (any when empty), and `allowed`, from each value to the values it may move to. A value without an entry is final. |
| `append_only` | Records are never updated or deleted. |
| `no_delete` | Records are never deleted. |

## 2. Check it, then create it

Creating needs `platform:write`. Check first; the answer lists every problem with its path, or the table changes the save would make:

```sh
omzero api POST /api/v1/platform/apis/_validate --data "$(jq '{slug, spec}' assets.json)"
```

```json
{"ok": true, "issues": [], "changes": [{"op": "create_table"}, {"op": "create_unique", "name": "serial_number", "fields": ["serial"]}]}
```

Then create it:

```sh
omzero api POST /api/v1/platform/apis --data @assets.json
```

In the app, **Builder → APIs → New API** does the same with a form, and shows the generated TypeScript types and OpenAPI next to the editor.

## The generated API

| Operation | Method and path | Notes |
|-----------|-----------------|-------|
| `x.<slug>.list` | `GET /api/v1/x/<slug>` | Newest first. `limit`, `cursor`, `sort=<field>` or `sort=-<field>`, `q` for text search, and `<field>=<value>` to filter by equality. |
| `x.<slug>.create` | `POST /api/v1/x/<slug>` | The fields; may carry a client-chosen version 7 `id`. Answers `201` with the record. |
| `x.<slug>.get` | `GET /api/v1/x/<slug>/{id}` | |
| `x.<slug>.update` | `PATCH /api/v1/x/<slug>/{id}` | Sets the given fields; `null` clears an optional one. Left out with `append_only`. |
| `x.<slug>.delete` | `DELETE /api/v1/x/<slug>/{id}` | Answers `204`. Left out with `append_only` or `no_delete`. |
| `x.<slug>.query` | `POST /api/v1/x/<slug>/_query` | `{"where": [{"field", "op", "value"}], "q", "sort", "limit", "cursor"}`. Conditions are ANDed. |
| `x.<slug>.batch` | `POST /api/v1/x/<slug>/_batch` | 1 to 100 ops in one transaction; all succeed or none does. |

Query operators: `eq`, `ne`, `lt`, `lte`, `gt`, `gte`, `in` (the value is an array), `contains`, `starts_with`, `is_null`, `not_null`.

A batch op is `{"op": "create", "data": {…}, "ref": "a"}`, `{"op": "update", "id": "…", "patch": {…}, "expect": {…}}` or `{"op": "delete", "id": "…", "expect": {…}}`. A later op may use the string `"$ref:a"` for the id of the record created with `ref: "a"`. `expect` lists values the stored record must have, or the batch fails with nothing written.

```sh
omzero x assets create --data '{"name": "Laptop 14", "kind": "laptop", "serial": "SN-1001"}'
omzero x assets list --status in_stock --sort name
omzero x assets query --data '{"where": [{"field": "cost", "op": "gte", "value": 1000}], "sort": "-cost"}'
omzero x assets batch --data '{"note": "Two monitors", "ops": [
  {"op": "create", "data": {"name": "Monitor A", "kind": "monitor"}},
  {"op": "create", "data": {"name": "Monitor B", "kind": "monitor"}}]}'
```

The MCP tools are `x_assets_list`, `x_assets_create` and so on. `GET /api/v1/platform/apis/assets/types.ts` returns TypeScript types for the records and bodies, handy in a [plugin](plugin.md).

## Permissions

Reading records needs `x.<slug>:read` and writing them needs `x.<slug>:write`. Admins hold every permission. Managing the spec needs `platform:read` to read it, `platform:write` to create, change and archive it, and `platform:admin` to purge it.

Creating an API makes its three permissions, and so does the save that restores an archived one. A change to a live API keeps the permissions it has, so the save does not wait on Keycloak. If making them fails, the API is still saved, and its next save or the next server start makes them.

Writes are recorded in the audit log, with the `note` of a batch.

## Change a spec

Send the whole new spec with `PUT /api/v1/platform/apis/<slug>`. Each save is a new revision; pass the `revision` you edited, and a newer stored one is a `409 stale_revision`.

```sh
omzero api GET /api/v1/platform/apis/assets            # the spec and its revision
omzero api PUT /api/v1/platform/apis/assets --data @assets-v2.json
omzero api GET /api/v1/platform/apis/assets/revisions
```

`assets-v2.json` holds `{"spec": {…}, "revision": 1, "note": "…", "drop": []}`. What a change may do:

- **Add a field.** Adds a column.
- **Rename a field.** Give the new field `"from": "<old name>"` and remove the old one. The column is renamed and keeps its data. The type class must stay the same.
- **Remove a field.** List it in `drop` as well; its column and data are deleted. Without `drop`, removing a field is an error, so data is never lost by accident.
- **Change a field's type.** Only within the same storage class, such as `string` to `enum` or `integer` options. A change of class, such as `string` to `integer`, is refused; add a new field instead.
- **Change rules.** Unique rules are created and dropped as needed. Other rules apply to the next write.

`_validate` with the new spec and `drop` shows exactly these changes before you save.

## Archive and purge

```sh
omzero api DELETE /api/v1/platform/apis/assets               # archive: hidden, table and records kept
omzero api PUT /api/v1/platform/apis/assets --data @assets.json  # a save restores an archived API
omzero api DELETE '/api/v1/platform/apis/assets?mode=purge'  # purge: drops the table (platform:admin)
```

An archived API keeps its `x.<slug>:*` permissions and every role that grants them, so after a restore people have the access they had. While it is archived, its records answer 404. A purge also deletes the permissions and takes them out of every role.

An archived API keeps its slug: a `POST` with that slug answers `409 api_exists`, and its hint says so. Restore the API with a `PUT`, or purge it first to create a new one.

A layout overlay may hold a page whose sections read an API that was archived or purged since. The page stays, and the overlay still saves: a save checks only the ops it adds or changes, so an op sent again as it is stored passes. A new or changed op whose section names an API that is not live answers `400 invalid_spec` at that op. A save of the base layout skips the views bound as in the stored base. A new or changed one naming an API that is not live answers `400 invalid_spec` at its path.
