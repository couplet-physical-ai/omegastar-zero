# Mentions

How text names a person or an object, in one form that every module stores, shows and notifies. The app's `MentionInput`, the Docs editor, the `mentions.*` operations and the plugin SDK all read and write this form.

## Markup

A mention is stored inline in plain text as:

```text
@[Label](kind:id)
```

```text
Ask @[Ada Lovelace](person:0193a8c4-7b1e-7c4a-9d2f-5be0c1a2f3d4) about @[Q1 plan](doc:0193b0c4-1f2e-7a3b-8c4d-9e0f1a2b3c4d).
```

| Part | Rule |
|------|------|
| `Label` | What people see after `@`: a person's name, a page title. One line; writers turn newlines and runs of spaces into one space. `\` escapes the next character, so `]` is written `\]` and `\` is written `\\`. It may not be empty. |
| `kind` | `[a-z][a-z0-9_-]*`. Known kinds are below. |
| `id` | `[A-Za-z0-9-]+`, the object's id. People and pages use their UUID. |

Readers also accept `[@Label](kind:id)`, the form a rich text's Markdown export gives for a mention link (see [Rich text](#rich-text)). Writers always write `@[Label](kind:id)`.

Anything else is ordinary text: `@[Bad](Person:x)` (upper-case kind), `@[](person:1)` (empty label), `[Ada](person:1)` (no `@`), and a label that runs over a line break.

The label is a snapshot from when the mention was written. The id is what counts: renaming a person changes neither whom the mention points at nor whom it notifies. Show the label as `@Label`, a link to the object. The app opens `person` at `/people/<id>` and `doc` at `/docs/pages/<id>`.

### Kinds

| Kind | Points at | Notified |
|------|-----------|----------|
| `person` | A person in the People directory, by `omz.people.id`. | Yes, the person, if active and allowed to read where the text is. |
| `doc` | A Docs page, by page id. | No. |
| `task` | A task in Tasks, by the engine's task id. The app opens it at `/tasks/<id>`. | No. Tasks tells the people a description or comment mentions. |

A reader that does not know a kind keeps the mention as text and shows it as `@Label`.

## Rich text

Docs pages are ProseMirror documents. A mention there is a text node `@Label` with a link mark whose `href` is `kind:id`:

```json
{"type": "text", "text": "@Ada Lovelace", "marks": [{"type": "link", "attrs": {"href": "person:0193a8c4-7b1e-7c4a-9d2f-5be0c1a2f3d4"}}]}
```

The page's Markdown export writes that as `[@Ada Lovelace](person:0193a8c4-…)`, which reads back as the same mention.

## Who is notified

The module that stores the text notifies, through omz-notify, the people it newly mentions, and nobody twice for one save:

- A Docs page notifies the people it mentions by id who the previous version did not mention. It also notifies people named the older way, `@name`, outside mention links; `name` is the part of an email before `@`, or a whole email. Only people who may read the page's space hear of it.
- A Docs comment notifies every person it mentions by id or by `@name`, again only readers of the space.
- Any other module calls `POST /api/v1/mentions/notify` (below), which tells the people a text mentions, as the caller.

The writer is never told about their own mention.

The Rust parser is `omz_mentions::markup`: `parse`, `people` (the person ids, each once, in order), `plain` (the text as people read it), `linked_people` and `without_linked_people` for rich text. The app's is `app/src/ui/mentions.ts`, and the plugin SDK's is in `@omegastar-zero/sdk`.

## Operations

Both run as the caller, with their permissions, through HTTP, MCP and the CLI alike.

### `mentions.search`

`GET /api/v1/mentions/search`, MCP tool `mentions_search` (read-only), CLI `omzero mentions search`.

| Parameter | Meaning |
|-----------|---------|
| `q` | Words to find. Every word must appear in a person's name, email or title, or in a page title. Tasks are what the task engine's search finds for the words. Empty lists every person and page, and no tasks. |
| `kinds` | Comma-separated kinds in the order results come: `person`, `doc`, and the kinds modules add, such as `task`. Default: every kind the caller may read, people first, then pages, then the modules' kinds. |
| `limit` | Results per page, 1 to 50, default 20. |
| `cursor` | The `next_cursor` of the previous page, with the same `q` and `kinds`. |

People need `people:read` and only active people are listed. Pages need `docs:read`, `docs:write` or `docs:admin`, and come only from spaces the caller may read. Tasks need `tasks:read`, `tasks:write` or `tasks:admin`; the engine searches with the caller's own key, so only their tasks come back. Asking for a kind you may not read is `403`; an unknown kind is `400 unknown_kind`. A module that is turned off adds nothing. Within a kind, names and titles that start with `q` come first. When a module's search fails, its kind adds nothing and the rest still comes back.

A module adds a kind with `omz_mentions::hooks::register`, when the server starts. Its hook gets the caller, the words, and how many of its hits to skip and to return. It answers with an id, a label, a detail and an app path for each hit. Tasks registers `task`.

```json
{
  "items": [
    {"kind": "person", "id": "0193a8c4-…", "label": "Ada Lovelace", "detail": "ada@example.com",
     "url": "/people/0193a8c4-…", "markup": "@[Ada Lovelace](person:0193a8c4-…)"},
    {"kind": "doc", "id": "0193b0c4-…", "label": "Q1 plan", "detail": "Engineering",
     "url": "/docs/pages/0193b0c4-…", "markup": "@[Q1 plan](doc:0193b0c4-…)"}
  ],
  "next_cursor": null
}
```

`detail` is a person's email, the name of the page's space, or a task's ref, such as `OPS-3`. `markup` is what to store: `@[Pour the slab](task:<id>)` for a task.

Chat has no mention objects here: chat messages live in the chat server, which has its own `@**Name**` mentions and notifies on its own.

### `mentions.notify`

`POST /api/v1/mentions/notify`, MCP tool `mentions_notify`, CLI `omzero mentions notify --data '…'`.

```json
{"text": "@[Ada Lovelace](person:0193a8c4-…) can you check this?", "url": "/x/tasks/42", "title": "Fix the login page"}
```

| Field | Meaning |
|-------|---------|
| `text` | Text with mentions. Each person it mentions is told once. At most 20 people; more is `400 too_many_mentions`. |
| `url` | App path the notification opens, starting with `/`. |
| `title` | Optional. What the text is in: the notification reads "Ada mentioned you in Fix the login page", else "Ada mentioned you". |

It needs `people:read` and a caller who is a person (`401` otherwise). The notification is of kind `module` and its actor is the caller. Its body is the text as people read it, cut at 280 characters, and its data is `{"sender": <caller id>, "mention": true}`.

```json
{"notified": ["0193a8c4-…"], "skipped": []}
```

`skipped` lists people mentioned but not told: the caller, ids that are not an active person, and anyone while notifications are off. It does not check whether those people may read `url`; send only what they may see.
