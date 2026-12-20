# Sidebar

The sidebar shows a few pinned pages at the top and everything else under **More**. Pressing **More** opens the rest of the list in place, below the pinned pages, and pressing it again closes it. The app remembers on each device, per person, whether More was open. The desktop app has this More too. On a phone the tab bar shows the first four pinned pages, and **More** opens the full list above the tab bar; it closes when you pick a page.

Until someone changes it, Tasks, Chat and Docs are pinned and every other module waits under More.

## Groups

A module with several pages of its own, such as Procurement, gets its own group in the sidebar. The group is one row with its name that opens the list of its pages in place below it, the way More does. A group starts closed. The app remembers on each device, per person, which groups you left open. While a group is closed and you are on one of its pages, its row names that page.

A group sits after the pinned pages until someone places it. You can pin it higher or move it under More, like a module; under More it opens inside More's list. On a phone a group never takes a tab in the tab bar: it is a row in the list **More** opens, and it opens in place there too.

Service modules with a UI show as groups. Other plugins choose: their spaces stay titled lists under More unless the plugin asks for a group.

## Your own sidebar

Under **Settings → Sidebar** anyone can arrange their own sidebar. Drag a module or a group between **Pinned** and **Under More** or up and down a list; from the keyboard, use the arrow buttons and **Pin** / **Move to More**. The preview beside the lists shows the sidebar and the phone's tab bar as they will look. **Save** keeps the layout on the server, so it follows you to every device.

Your own layout always beats the server default. A module that arrives later and is not in your layout goes where the default puts it. **Reset to default** drops your layout, and you follow the default again.

## The server default (admins)

Under **Settings → Default sidebar** an admin sets the layout for everyone who has not arranged their own, on the same kind of screen. A module the default does not name goes under More, and a group it does not name sits after the pinned pages. **Reset to built-in** brings back Tasks, Chat and Docs pinned; save to apply it.

Whatever a layout says, the sidebar shows only the pages the person may open: a module that is off, or one meant for admins, stays out of it.

## For agents

These settings are operations of the `ui` module. `ui.sidebar_get` gives the layout that applies to the caller and its `source`: `personal`, `default` or `built_in`. `ui.sidebar_default_get` and `ui.sidebar_default_put` read and set the default; setting it needs `admin`. `ui.sidebar_personal_get`, `ui.sidebar_personal_put` and `ui.sidebar_personal_delete` work on the caller's own. A layout is `{"pinned": [ids…], "more": [ids…]}`, with module ids as in `omzero api GET /api/modules` and group ids, which are space ids such as `procure`. See [contract/ui.md](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/contract/ui.md), the [CLI](../agents/cli.md#sidebar) and [MCP](../agents/mcp.md#sidebar).
