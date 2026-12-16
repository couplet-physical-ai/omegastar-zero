# Docs

Docs is a wiki: team spaces and a personal space for each person, holding trees of pages that several people edit at the same time. Pages have comments, versions, labels, attachments and templates, and everything is searchable. Docs ships turned off; an admin turns it on under **Settings → Modules**, or with `omzero api PATCH /api/modules/docs --data '{"enabled": true}'`.

![A page](../assets/screens/docs-page.png)

## Spaces

- **Team spaces** have a key of 2 to 16 capital letters and digits, such as `ENG`, a name, a description, an icon and a home page. A space can be archived, and deleting one needs its key as confirmation. A server admin can restore a deleted space, and its key stays reserved meanwhile.
- **Personal spaces** are made on a person's first visit to Docs, with the key `~` and their name, such as `~ana`. Only the owner sees one; server admins do not. A personal space cannot be deleted, archived or shared with anyone else, and it is listed first.
- Stars and watches work on spaces and pages. **Recent** lists the pages you visited or edited lately.

## Pages

- Pages form a tree in each space. They can be moved within a space or to another, reordered, and copied with their children (up to 500 pages).
- The editor has headings, lists, task lists, tables, code blocks, callouts, quotes, images, files, embeds, math, diagrams, a table of contents, child page lists, links to other pages and link cards. Links to pages that no longer exist are marked.
- **Live editing.** Everyone on a page sees the others' edits as they type, with their carets and names. Edits made offline merge on reconnect, and every edit the server acknowledged survives a restart. A person who loses access is disconnected within 30 seconds. The desktop and phone apps edit live too, over the server's pinned certificate. Live editing takes browser connections only from the server's own address or domain; see [Install](../install.md).
- **Versions.** The server saves versions on its own as people edit, and anyone who can edit may save a named one. Versions can be viewed, compared word by word with another version or the current page, and restored.
- **Trash.** Deleting a page moves it and its subtree to the space's trash, where it can be restored or deleted forever.
- **Export.** A page exports as Markdown, standalone HTML or print HTML, and a subtree exports as a zip.
- **Labels and backlinks.** Pages carry labels, and each page lists the pages that link to it or include it.
- **Attachments.** Files up to 64 MiB per upload: pasted or dropped images, covers and file blocks. Downloads check access to the page. Files no page uses any more are removed on their own.
- **Templates.** Templates are global or belong to one space. A page can be saved as a template, and new pages start from one.

## Access

Each grant gives a principal one level on a space or a page: `view`, `comment`, `edit` or `admin`, each including the ones before it. A principal is `everyone`, a person, a department, a team, a group or a role. Pages inherit the access of their parent and their space. A page can be restricted to its own grants, and unrestricted again. One admin grant must remain on every space, and you cannot remove your own admin.

Anyone who can see that a page exists but cannot open it may ask for access. The page's admins get the request and grant or deny it. People who are given access by name get a notification.

| Permission | Allows |
|------------|--------|
| `docs:read` | Use Docs: read and comment where your grants allow. |
| `docs:write` | Create spaces and pages, and edit where your grants allow. |
| `docs:admin` | The health counters and the import map. |

Members get `docs:read` and `docs:write`. Server admins can restore deleted spaces and see every team space, but not anyone's personal space.

## Comments, mentions and notifications

- Comments go on the page or inline on a passage. Inline comments stay attached to their text as the page changes. Threads take replies, and comments can be edited, deleted, resolved, reopened and reacted to with emoji.
- Type `@` in the editor or in a comment to mention a person. The text becomes `@[Name](person:<id>)`, which shows as a link. The person is notified once, and not again when the page is saved later.
- Notifications go to the server's inbox and the apps: mentions, replies, shares, access requests, and edits to pages and spaces you watch. Edits are grouped, so a busy page does not send one notification per keystroke.

## Search

Search covers the titles and text of every page you can open, with stemming, `"exact phrases"`, `-excluded` words and `or`. When no page matches, it falls back to typo-tolerant title matching, which uses the `pg_trgm` extension when the database has it. Filters narrow by space, label, author and date. Quick find matches titles as you type. Pages you cannot open never show up and are never counted.

## Agents

Every Docs feature is an API operation, so it is also an MCP tool and an `omzero docs` command. [MCP](../agents/mcp.md#docs) lists all of them with the rules for editing by block id and `base_rev`, and the [CLI](../agents/cli.md#docs) has a worked sequence. A test in the server fails when a Docs route has no operation id, or when an operation is missing from that list.

```sh
omzero docs me get
omzero docs page get 0194… --format markdown
omzero docs search --q runbook
```

## Storage and backups

Pages, versions, comments and attachments live in the server's database, in the `omz` schema, so the database backup holds them. For big installs, the platform setting `docs.blob_store` can be set to `"fs"`: new uploads then go to files under `/var/lib/omegastar-zero/docs-blobs`, and that directory must join the backup set. Files already stored stay where they are.

## Upgrading from v0.1

Docs from v0.1 converts on its own when v0.2 first starts; see [Upgrade](../upgrade.md#docs). Page, comment and attachment ids stay the same, so old links keep working. Space keys become capital letters and digits (`eng-docs` becomes `ENGDOCS`), and the old keys still open their spaces.
