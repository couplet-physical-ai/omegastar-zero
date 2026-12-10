# Design system

Omegastar Zero is a work tool people keep open all day, so the interface stays quiet: warm neutral surfaces, one accent, thin hairlines, and type that does most of the work. This page lists the tokens, the shared components and the rules every screen follows. Module authors, plugin authors and contributors should build from these pieces rather than adding their own colors or spacing.

The tokens live in `app/src/styles/tokens.css`, the components in `app/src/ui/`, and the app shell in `app/src/styles.css`. Plugins and service-module pages get the same custom properties and `ui-*` classes at runtime.

## Principles

- **Neutral first.** Surfaces, text and lines come from one warm grey ramp. Color is information, not decoration.
- **One accent.** Steel marks the primary action, focus, selection, links and progress. Nothing else is blue.
- **Hairlines, not boxes.** Edges are 1px lines of translucent ink, so they adapt to whatever surface they sit on.
- **Numbers in mono.** Counts, ids, times, sizes and code use JetBrains Mono with aligned digits.
- **Motion means something happened.** Things move when they open, arrive or change. Nothing loops while idle.
- **Light and dark are equals.** The app follows the operating system until someone picks a theme in the account menu or the sidebar footer.

## Color

### Neutral ramp

| Token | Value | Token | Value |
|-------|-------|-------|-------|
| `--n-0` | `#ffffff` | `--n-500` | `#858079` |
| `--n-25` | `#fbfaf8` | `--n-600` | `#67635e` |
| `--n-50` | `#f4f1eb` (Paper) | `--n-700` | `#4a4743` |
| `--n-100` | `#ece9e3` | `--n-750` | `#3a3835` |
| `--n-150` | `#e2dfd8` | `--n-800` | `#2a2927` |
| `--n-200` | `#cfcac3` (Fog) | `--n-850` | `#1d1c1a` (Graphite) |
| `--n-300` | `#b9b4ad` | `--n-900` | `#151413` |
| `--n-400` | `#a29d96` (Stone) | `--n-950` | `#050404` (Black) |

Steel runs from `--steel-300` `#a9c2e8` to `--steel-800` `#335b97`, with `--steel-500` `#5b8bd0` as the brand value.

### Semantic tokens

Components use these names only. Each has a light and a dark value.

| Token | Light | Dark | Use |
|-------|-------|------|-----|
| `--bg` | Paper | `#090807` | The canvas behind the sidebar and around the content panel |
| `--surface` | white | `#11100f` | The content panel, inputs |
| `--surface-2` | `#f9f8f5` | `#171614` | Group headers, code, wells, table headers |
| `--surface-3` | `#f1eee9` | `#201f1c` | Avatar fills, deeper wells |
| `--raised` | white | `#1a1917` | Cards, menus, dialogs, drawers, toasts |
| `--hairline` | ink at 9% | paper at 8.5% | Default edge |
| `--hairline-soft` | ink at 6% | paper at 5.5% | Row separators inside a surface |
| `--hairline-strong` | ink at 16% | paper at 15% | Controls, elevated surfaces |
| `--text` | Graphite | `#ede9e3` | Body text |
| `--text-2` | `#4a4743` | `#c3beb7` | Secondary text, idle nav rows |
| `--muted` | `#6e6a64` | `#8f8a83` | Labels, metadata (4.5:1 or better on every surface) |
| `--faint` | `#9c978f` | `#625e58` | Placeholders, glyphs; never for text people must read |
| `--accent` | `#4675bd` | `#4675bd` | Primary button fill, checked controls |
| `--link` | `#3a66a8` | `#7ea4de` | Links and accent-colored text (text-safe Steel) |
| `--accent-soft` | Steel at 12% | Steel at 17% | Focus halo, selection, mention chips |
| `--focus` | `#5b8bd0` | `#5b8bd0` | Focus outlines |
| `--hover` / `--active` | ink at 4.5% / 7.5% | paper at 5% / 8.5% | Pointer feedback |
| `--nav-active` | ink at 7% | paper at 7.5% | The filled pill behind the current item |
| `--ok` `--warn` `--error` `--info` | `#2e7d4f` `#8c5f0e` `#b83a32` `#3a66a8` | `#5dbb84` `#d9a441` `#e5776c` `#7ea4de` | Status words and dots |

Chart series, when a module draws one: `--viz-1` Steel, `--viz-2` Stone, `--viz-3` teal, `--viz-4` gold, `--viz-5` violet. Keep series to five, and label lines directly instead of relying on color alone.

## Type

Inter (variable, with optical sizing) for everything people read; JetBrains Mono for numbers, ids, dates and code. Both are bundled under the SIL Open Font License in `app/public/fonts` and load from the server, never from a CDN.

| Token | Size | Use |
|-------|------|-----|
| `--fs-xs` | 11px | Day separators, small captions |
| `--fs-sm` | 12px | Labels, metadata, chips |
| `--fs` | 13.5px | Body and controls |
| `--fs-md` | 14px | Page bar titles, section titles |
| `--fs-lg` | 15px | Dialog titles |
| `--fs-xl` | 18px | Card titles on sign-in and setup |
| `--fs-2xl` | 22px | Entity names, phone page titles |
| `--fs-3xl` | 28px | Space titles in Docs |

Weights are 400, 500, 600 and 650 (`--fw-bold`). Headings tighten as they grow: `--track-tight` (-0.006em) at body sizes, `--track-heading` (-0.014em) from 15px, `--track-display` (-0.022em) from 22px. Long-form text (Docs pages, profile bios) uses `--lh-prose` 1.65 within `--measure` (68ch).

## Space, shape and size

- Spacing is a 4px grid: `--s-1` 4px through `--s-12` 48px.
- Radii: `--r-xs` 4px (checkboxes, inline code), `--r-sm` 6px (nav rows, small buttons), `--r` 8px (controls), `--r-md` 10px (menus), `--r-lg` 12px (cards, the content panel), `--r-xl` 16px (dialogs, sign-in), `--r-pill` for chips.
- Controls are 36px tall (`--control-h`), 28px when small (`--control-h-sm`); page-bar buttons are 30px. Table and list rows are 40px (`--row-h`). On a phone the tab bar and the More sheet give every target at least 44px, and Connections grows its buttons and fields to 44px on touch screens.
- The sidebar is 240px; the page bar is 52px (48px on a phone). Page content is inset by `--content-px`: 28px, 20px under 900px, 14px on a phone.

## Surfaces and elevation

There are three tiers. The **canvas** (`--bg`) holds the sidebar. The **panel** (`--surface`) is the content area, inset 8px from the window with a hairline and a 12px radius. **Raised** surfaces (`--raised`) sit on the panel: cards, the detail panels in Access and Settings, menus, dialogs.

A raised card is three layers: its fill, a 1px `--hairline` border, and an inset top highlight (`--card-shadow`, which adds `--shadow-1` in light). Overlays use `--shadow-pop`. In dark, resting cards have no drop shadow; only open overlays do.

## Motion

| Token | Value | Use |
|-------|-------|-----|
| `--dur-instant` | 100ms | Press feedback |
| `--dur` | 160ms | Hover, color, menus, popovers |
| `--dur-base` | 240ms | Dialogs, toasts |
| `--dur-slow` | 320ms | Drawers, sheets, progress bars |
| `--ease-enter` | `cubic-bezier(0.16, 1, 0.3, 1)` | Things arriving |
| `--ease-exit` | `cubic-bezier(0.65, 0, 0.35, 1)` | Things leaving |

Menus drop 4px and fade in, dialogs scale from 97%, drawers slide 24px, phone sheets rise from the bottom. Skeletons shimmer only inside an `aria-busy` region. Under `prefers-reduced-motion` every duration is zero.

## The page

Every module page follows the same anatomy:

1. **The page bar** (`PageHeader`): the title (and, in People, the trail back), an optional one-line description in muted text, and the actions on the right with the primary action last. It sticks to the top of the panel and has a hairline under it.
2. **A tab band** (`Tabs` right after the page bar): the module's views as quiet pills, the current one filled. It joins the bar as its second band.
3. **The content**: a toolbar (search first, then filters as labelled selects or chips), then a grouped list, a table, cards, or a list beside a raised detail panel.

A page that spaces its children with a flex `gap` sets `--stack-gap` to that gap, and the bar and the band subtract it, so the band always sits flush under the bar.

Spaces and pages in Docs and the channel view in Chat fill the whole panel instead: an inner list on a faint tint on the left, the content on the right, each scrolling on its own.

Sign-in, setup and the server's `/install` page are the exception: one raised card on the canvas, with the product mark drawn large and faint behind it. Setup shows a step rail and the server's real progress; nothing advances unless the server reports it.

## Components

All of these are exported from `app/src/ui`.

| Component | Use |
|-----------|-----|
| `Button` | `variant` `default` (raised, hairline), `primary` (Steel, one per view), `ghost` (toolbars, rows) or `danger` (red text, never a red fill at rest); `size` `md` or `sm`; `icon`; `busy` shows a spinner and disables. |
| `IconButton` | A square ghost button with an accessible `label`. |
| `Field` | Label, control, hint and error stacked; pass a render function to receive the input id. |
| `Input`, `Select`, `Textarea`, `SearchField` | Hairline controls with a Steel focus ring and soft halo. `mono` for ids and keys. |
| `Checkbox`, `Switch` | Every checkbox in the app is drawn by the kit; a switch is a `role="switch"` button. |
| `Tabs` | Pill tabs with arrow-key movement. |
| `StatusDot` | A dot plus a colored word. The only way to show status. |
| `Badge`, `Chip` | Quiet pills with a hairline; a `Chip` with `onClick` toggles and shows its pressed state with the soft accent. |
| `Count` | A number in mono beside a label. |
| `Avatar` | Photo or initials on `--surface-3` with a hairline ring. Rows use 24px, cards 40px, profiles 72px. |
| `Card` | A raised panel with an optional head (title and actions). |
| `GroupHeader` | The header row of a grouped list: label, mono count, optional action. |
| `List`, `ListItem`, `Table` | 40-48px rows on soft hairlines with a hover tint. On a phone a `Table` stacks each row as a card, or scrolls sideways with `phone="scroll"`. |
| `PageHeader`, `Toolbar` | The page bar and the row of search and filters under it. |
| `Menu`, `Dialog`, `Drawer`, `Sheet` | One elevated surface and one set of entrances. Drawers open from the right for detail; sheets from the bottom on a phone. |
| `useToast` | Bottom-right toasts with a status dot, a message and an optional hint. |
| `EmptyState` | A small icon tile, a noun-phrase title, one sentence and at most one action. |
| `Kbd` | A key in a shortcut hint. |
| `Skeleton`, `Spinner` | Placeholders while loading. |
| `CopyField`, `CopyButton` | A value in mono with a copy action. |
| `Icon` | 24px-grid line icons drawn with a 1.75 stroke in the current color. |

The shell adds `Logo` (the app mark) and the command palette (⌘K or Ctrl K, or the Search row in the sidebar).

## Rules

- **Status is a dot and a word.** Never a colored border, a colored left rail, an outline, or a tinted box. Errors in forms are red text under the field.
- **Accent only where it belongs:** the primary button, focus, selection, checked controls, links, progress, unread markers. The current navigation item is a filled neutral pill, not a colored bar.
- **Edges are hairlines.** Use `--hairline`, `--hairline-soft` or `--hairline-strong`; never a solid grey or a color.
- **No raw values in components.** Colors, sizes, radii, shadows and durations come from tokens. If a value is missing, add a token.
- **Numbers, ids, dates and code are mono with tabular digits.**
- **Sentence case everywhere.** No uppercase kickers above titles, no taglines, no exclamation marks.
- **Empty states name what is missing and offer one action.** No essays and no decoration.
- **Motion only for real events.** Nothing animates while nothing is happening.
- **Phones keep their layout:** the bottom tab bar with More, page titles at 22px, tables as cards, inputs at 16px so iOS does not zoom.

## The mark and the icons

The mark is a ring with a dot: the ring in Paper, the dot in Steel, on a warm graphite tile. `app/src-tauri/icons/ios-icon.svg` is the full-bleed drawing used for the iPhone app. `app/src-tauri/icons/icon.svg` places it on a rounded tile with the desktop margin, and `android-foreground.svg` with `android-background.svg` make the Android adaptive icon. To regenerate the desktop and Android icons after changing a drawing:

```sh
cd app/src-tauri/icons
npx tauri icon app-icon.json -o /tmp/omz-icons
```

Then copy the desktop sizes (`32x32.png`, `64x64.png`, `128x128.png`, `128x128@2x.png`, `icon.png`, `icon.icns`, `icon.ico`) and the `android/` folder into `app/src-tauri/icons`, and the Android mipmaps into `app/src-tauri/gen/android/app/src/main/res`. The web app's `favicon.svg`, `icons/` and `manifest.webmanifest` live in `app/public`.

## The docs site

This site uses the same system on Material for MkDocs: the palette, Inter and JetBrains Mono from `docs/assets/fonts`, hairline tables, neutral callouts and screenshots framed like raised cards. The theme is `docs/assets/stylesheets/omz.css`; `mkdocs.yml` sets `primary: custom` and `accent: custom` so the stylesheet supplies every color.
