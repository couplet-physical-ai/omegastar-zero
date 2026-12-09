# Docs

Docs is a wiki: spaces of pages with rich text, revisions, comments, attachments, templates and search. It ships turned off; an admin turns it on under **Settings → Modules**.

![A page](../assets/screens/docs-page.png)

## What it does

- **Spaces.** A space has a key, a name, an icon and a visibility, with lists of members and groups who may see it.
- **Pages.** An ordered tree of pages per space. Pages are stored as ProseMirror JSON and can be read and written as Markdown too, which suits agents.
- **Revisions.** Every save makes a revision. Saving checks the version you edited, so two people cannot overwrite each other; the loser gets a `409` with the latest page. Any revision can be restored.
- **Comments.** Comment on a page, and resolve or reopen comments.
- **Attachments.** Files up to 20 MiB per page.
- **Templates.** Save a page as a space template and start new pages from it.
- **Search.** Titles and plain text of the pages you can see.
- **Trash.** Deleting a page moves it and its children to trash, where they can be restored or purged.
- **Favorites and recent pages** per person.

## Permissions

| Permission | Allows |
|------------|--------|
| `docs:read` | Read the spaces you can see. |
| `docs:write` | Create and edit pages, comments and templates in those spaces. |
| `docs:admin` | See and manage every space, its access and trash. |

Members get read and write.

## For agents

```sh
omzero docs spaces-list
omzero docs page-create eng --data '{"title": "Runbook", "format": "markdown", "content": "# Runbook\n\nSteps…"}'
omzero docs page-get 0193… --format markdown
omzero docs search --q runbook
```
