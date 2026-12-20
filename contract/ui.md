# Sidebar layout

The `ui` module keeps the sidebar's layout: one server default and one layout per person. Every operation needs a signed-in caller; `ui.sidebar_default_put` needs `admin`, and the personal operations need a person (a user, or an API key, which acts for its owner).

## Layout

```json
{"pinned": ["tasks", "chat", "docs"], "more": ["erp", "people"]}
```

- `pinned`: module ids at the top of the sidebar and, the first four of them, in the phone's tab bar, in order.
- `more`: module ids under More, in order. Optional, default `[]`.
- Ids are lowercase letters, digits, `-` and `_`, start with a letter, and are at most 64 characters. Each id appears once across both lists, at most 200 in all. Anything else answers `400 invalid_sidebar`; unknown fields answer `400`.
- Ids are the app's page ids: a module's id, as in `GET /api/modules`, or `builder` for the Builder. Since 0.3.0 an id may also name a space the app shows as a sidebar group, such as `procure`. A space is a group when its plugin's manifest says `"group": true`, or, without a word, when it comes from a service module's plugin (`service.<id>`); see [the plugin manifest](../docs/build/plugin.md#sidebar-groups).

## Resolution

1. The server default is the saved one, or the built-in `{"pinned": ["tasks", "chat", "docs"], "more": []}`.
2. A person's own layout wins. Ids it leaves out keep their place from the default, after its own ids in each list.
3. A module neither names goes under More, after the listed ones, in nav order. A group neither names sits after the pinned ones.
4. The app shows only the pages the person may open, whatever the layout lists.

## Operations

| Operation | Method and path | Answer |
|-----------|-----------------|--------|
| `ui.sidebar_get` | `GET /api/v1/ui/sidebar` | `{"source": "personal" \| "default" \| "built_in", "pinned": […], "more": […]}`: the resolved layout, without built-in modules that are turned off. |
| `ui.sidebar_default_get` | `GET /api/v1/ui/sidebar/default` | `{"saved": bool, "pinned", "more", "updated_at": string \| null}`; unsaved, the built-in layout. |
| `ui.sidebar_default_put` | `PUT /api/v1/ui/sidebar/default` | The saved default, as above. Recorded in the audit log as `ui.sidebar_default_put`. |
| `ui.sidebar_personal_get` | `GET /api/v1/ui/sidebar/personal` | The caller's layout; unsaved, `saved: false` with empty lists. |
| `ui.sidebar_personal_put` | `PUT /api/v1/ui/sidebar/personal` | The caller's saved layout. |
| `ui.sidebar_personal_delete` | `DELETE /api/v1/ui/sidebar/personal` | `204`; the caller follows the default again. |

Layouts live in `omz.ui_sidebars`, one row per owner; the default's owner is the nil UUID.
