# Sidebar

The sidebar shows a few pinned pages at the top and everything else under **More**. Pressing **More** opens the rest of the list in place, below the pinned pages, and pressing it again closes it. The app remembers on each device, per person, whether More was open. The desktop app has this More too. On a phone the tab bar shows the first four pinned pages, and **More** opens the full list above the tab bar; it closes when you pick a page.

Until someone changes it, Tasks, Chat and Docs are pinned and every other module waits under More.

## Your own sidebar

Under **Settings → Sidebar** anyone can arrange their own sidebar. Drag a module between **Pinned** and **Under More** or up and down a list, or use the arrow buttons and **Pin** / **Move to More** from the keyboard. The preview beside the lists shows the sidebar and the phone's tab bar as they will look. **Save** keeps the layout on the server, so it follows you to every device.

Your own layout always beats the server default. A module that arrives later and is not in your layout goes where the default puts it. **Reset to default** drops your layout, and you follow the default again.

## The server default (admins)

Under **Settings → Default sidebar** an admin sets the layout for everyone who has not arranged their own, on the same kind of screen. A module the default does not name goes under More. **Reset to built-in** brings back Tasks, Chat and Docs pinned; save to apply it.

Whatever a layout says, the sidebar shows only the pages the person may open: a module that is off, or one meant for admins, stays out of it.

## For agents

These settings are operations of the `ui` module. `ui.sidebar_get` gives the layout that applies to the caller and its `source`: `personal`, `default` or `built_in`. `ui.sidebar_default_get` and `ui.sidebar_default_put` read and set the default; setting it needs `admin`. `ui.sidebar_personal_get`, `ui.sidebar_personal_put` and `ui.sidebar_personal_delete` work on the caller's own. A layout is `{"pinned": [ids…], "more": [ids…]}`, with module ids as in `omzero api GET /api/modules`. See [contract/ui.md](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/contract/ui.md), the [CLI](../agents/cli.md#sidebar) and [MCP](../agents/mcp.md#sidebar).
