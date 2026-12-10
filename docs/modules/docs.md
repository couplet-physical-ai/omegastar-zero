# Docs

Docs is a wiki: spaces of pages with rich text, revisions, comments, attachments, templates and search. It ships turned off; an admin turns it on under **Settings → Modules**.

![A page](../assets/screens/docs-page.png)

## What it does

- **Spaces.** A space has a key, a name, an icon and a visibility: open to everyone, or only to its members and groups. In a members-only space each person or group either reads or also writes; the space's **Access** panel sets this.
- **Pages.** An ordered tree of pages per space. Pages are stored as ProseMirror JSON and can be read and written as Markdown too, which suits agents.
- **Revisions.** Every save makes a revision. Saving checks the version you edited, so two people cannot overwrite each other; the loser gets a `409` with the latest page. Any revision can be restored.
- **Comments.** Comment on a page, and resolve or reopen comments.
- **Attachments.** Files up to 20 MiB per page.
- **Templates.** Save a page as a space template (**Save as template** on the page) and start new pages from it. The space's **Templates** panel renames and deletes them; pages made from a deleted template stay.
- **Search.** Titles and plain text of the pages you can see.
- **Trash.** Deleting a page moves it and its children to trash, where they can be restored or purged.
- **Favorites and recent pages** per person.

## Permissions

| Permission | Allows |
|------------|--------|
| `docs:read` | Read the spaces you can see. |
| `docs:write` | Create and edit pages, comments and templates in those spaces. |
| `docs:admin` | See and manage every space, its access and trash. |

Members get read and write. In a members-only space, `docs:write` lets a person change pages and templates only when they created the space or are listed (themselves or through a group) with write access; with read access they can still read and comment. The creator of a space and Docs admins change its access.

## For agents

```sh
omzero docs spaces-list
omzero docs page-create eng --data '{"title": "Runbook", "format": "markdown", "content": "# Runbook\n\nSteps…"}'
omzero docs page-get 0193… --format markdown
omzero docs search --q runbook
omzero docs space-access-get eng
omzero docs space-access-update eng --data '{"visibility": "members", "members": [{"person_id": "0193…", "level": "read"}], "groups": [{"key": "engineer", "level": "write"}]}'
```

In `space-access-update`, a bare person id or group key means write access.
