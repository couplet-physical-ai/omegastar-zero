# Design system

People keep Omegastar Zero open all day, so the interface stays quiet. Surfaces are warm neutrals with one accent color and thin hairlines, and type does most of the work.

This page lists the tokens, the shared components and the rules every screen follows. Build modules and plugins from these pieces instead of adding colors or spacing of your own. The tokens live in `app/src/styles/tokens.css`, the components in `app/src/ui/` and the app shell in `app/src/styles.css`.

Plugins and service-module pages get the same custom properties and `ui-*` classes at runtime.

## Principles

- Surfaces, text and lines come from one warm grey ramp. Color carries information and nothing else.
- Steel is the only accent. It marks the primary action, focus, selection, links and progress, and nothing else is blue.
- Edges are 1px lines of translucent ink, so they adapt to whatever surface they sit on.
- Counts, ids, times, sizes and code use JetBrains Mono with aligned digits.
- Things move when they open, arrive or change. Nothing loops while the app is idle.
- Light and dark get the same care. The app follows the operating system until someone picks a theme in the account menu or the sidebar footer.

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

A module that draws a chart takes its series colors from `--viz-1` to `--viz-5`: Steel, Stone, teal, gold and violet. Label lines directly so color is never the only cue.

## Type

Everything people read is set in Inter, the variable version with optical sizing. Numbers, ids, dates and code use JetBrains Mono. Both fonts ship under the SIL Open Font License in `app/public/fonts` and load from the server, never from a CDN.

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

Weights are 400, 500, 600 and 650, the last one being `--fw-bold`. Headings tighten as they grow: `--track-tight` is -0.006em at body sizes, `--track-heading` is -0.014em from 15px and `--track-display` is -0.022em from 22px. Docs pages and profile bios set long text at a line height of 1.65 (`--lh-prose`) and at most 68 characters wide (`--measure`).

## Space, shape and size

Spacing is a 4px grid, from `--s-1` at 4px to `--s-12` at 48px.

| Radius | Value | Use |
|--------|-------|-----|
| `--r-xs` | 4px | Checkboxes, inline code |
| `--r-sm` | 6px | Nav rows, small buttons |
| `--r` | 8px | Controls |
| `--r-md` | 10px | Menus |
| `--r-lg` | 12px | Cards, the content panel |
| `--r-xl` | 16px | Dialogs, the sign-in card |
| `--r-pill` | full | Chips |

| Size | Value |
|------|-------|
| Control height, `--control-h` | 36px |
| Small control, `--control-h-sm` | 28px |
| Page bar buttons | 30px |
| Table and list rows, `--row-h` | 40px |
| Sidebar | 240px |
| Page bar | 52px, 48px on a phone |
| Page inset, `--content-px` | 28px, 20px under 900px, 14px on a phone |

On a phone the tab bar and the More sheet give every target at least 44px. Connections also grows its buttons and fields to 44px on touch screens.

## Surfaces and elevation

There are three tiers. The canvas, `--bg`, holds the sidebar. The panel, `--surface`, is the content area, inset 8px from the window with a hairline and a 12px radius. Raised surfaces use `--raised` and sit on the panel: cards, the detail panels in Access and Settings, menus and dialogs.

A raised card has three layers: its fill, a 1px `--hairline` border and an inset highlight along its top edge. `--card-shadow` draws the highlight, plus `--shadow-1` in light. Overlays use `--shadow-pop`. In dark, cards at rest cast no shadow; only open overlays do.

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

## Navigation

The sidebar starts with the three places people spend the day: Tasks, Chat and Docs, in that order. Everything else sits under one More row below them: People, Connections, Access, Passwords, the Builder, plugin pages, the Builder's spaces and Settings. More opens a menu. On one of its pages, the row is the current item and names that page in muted text. A module that is turned off leaves the sidebar, except Tasks, which stays and says it is not set up on this server. Sign-in lands on the first of Tasks, Chat and Docs that is on.

On a phone the bottom tab bar holds the same three and More, which opens a sheet with the rest. The command palette reaches every page from either.

## The page

Every module page is built from the same three parts.

| Part | Component | Contents |
|------|-----------|----------|
| Page bar | `PageHeader` | The title, an optional one-line description in muted text, and the actions on the right with the primary action last. People adds the trail back to the directory. The bar sticks to the top of the panel above a hairline. |
| Tab band | `Tabs` right after the page bar | The module's views as quiet pills, with the current one filled. It joins the bar as a second band. |
| Content | `Toolbar`, then lists, tables or cards | Search first, then filters as labelled selects or chips. Below them sits a grouped list, a table, cards, or a list beside a raised detail panel. |

A page that spaces its children with a flex `gap` sets `--stack-gap` to match, so the band stays flush under the bar.

Docs and Chat work differently. Their spaces, pages and channels fill the whole panel, with an inner list on a faint tint at the left and the content at the right. Each side scrolls on its own.

Sign-in, setup and the server's `/install` page show one raised card on the canvas, with the product mark drawn large and faint behind it. Setup adds a step rail and shows the progress the server reports, and nothing advances until the server says so. This is the first screen a new team sees, so it gets the most room.

## Components

All of these are exported from `app/src/ui`.

| Component | Use |
|-----------|-----|
| `Button` | `variant` `default` (raised, hairline), `primary` (Steel, one per view), `ghost` (toolbars, rows) or `danger` (red text, never a red fill at rest); `size` `md` or `sm`; `icon`; `busy` shows a spinner and disables. |
| `IconButton` | A square ghost button with an accessible `label`. |
| `Field` | Label, control, hint and error stacked; pass a render function to receive the input id. |
| `Form`, `useForm` | The one form of the app and its plugins: a draft per form key in `sessionStorage` (never secrets), rules checked on the page, errors under their fields with a list at the top of long forms, the server's `error.fields` on the fields, and a restored draft announced with Discard. |
| `TextField`, `TextAreaField`, `SelectField`, `CheckboxField`, `DateField`, `SecretField`, `PickerField`, `FileField`, `FormField` | Labelled fields of a `Form`; `FormField` wraps any control. Every label says "Required" or "Optional" in small muted text, read from the rule that validates the field, and the control carries `required`. |
| `FormActions`, `SubmitButton`, `FormDialog` | Cancel (which forgets the draft) and submit; a form in a dialog whose close button keeps the draft. |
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
| `PeoplePicker` | The one way to choose people. One person (`multiple={false}`) or several as chips with an avatar and a remove button. Typing searches the directory; an empty field offers the people picked lately. `by="email"` for lists keyed by email. |
| `PersonSearch` | A search field that hands one picked person to the page and clears, for "add someone" rows. |
| `MentionInput` | A textarea where `@` opens the same people menu at the caret. A picked person shows as `@Name` on the soft accent and is stored as `@[Name](person:<id>)`; Backspace removes a mention whole. |
| `MentionText` | Stored text with each mention as an `@Name` link. |
| `PeopleMenu` | The listbox the three above share: avatar, name, then title or email in muted text, and a footer with the keys. The Docs editor opens it for `@` too, and there Backspace removes a mention whole as well. |

The shell adds `Logo` (the app mark) and the command palette (⌘K or Ctrl K, or the Search row in the sidebar).

## Rules

- Show status with a dot and a colored word. Never use a colored border, a colored left rail, an outline or a tinted box. Form errors are red text under the field.
- Build every form with `Form`. A failed save leaves the form filled and says what is wrong on the same page; never a separate error page, never a cleared field. A list of things people can create ends with "Add new …" (`create`), shown only to people who may create one.
- Keep the accent for the primary button, focus, selection, checked controls, links, progress and unread markers. The current navigation item is a filled neutral pill.
- Draw edges with `--hairline`, `--hairline-soft` or `--hairline-strong`, never with a solid grey or a color.
- Take colors, sizes, radii, shadows and durations from tokens. If a value is missing, add a token.
- Set numbers, ids, dates and code in mono with tabular digits.
- Write in sentence case. Leave out uppercase kickers above titles, taglines and exclamation marks.
- Give an empty state a name for what is missing and at most one action.
- Animate only real events. When nothing is happening, nothing moves.
- On a phone keep the bottom tab bar with More, 22px page titles, tables as cards and 16px inputs, so iOS does not zoom.
- Choose people with `PeoplePicker` and mention them with `MentionInput`. Never a select of names, a free email field or a picker of your own. Their menus are comboboxes: arrow keys move, Enter or Tab picks, Escape closes.

## The mark and the icons

The mark is a ring with a dot: the ring in Paper, the dot in Steel, on a warm graphite tile. `app/src-tauri/icons/ios-icon.svg` is the full-bleed drawing used for the iPhone app. `app/src-tauri/icons/icon.svg` places it on a rounded tile with the desktop margin, and `android-foreground.svg` with `android-background.svg` make the Android adaptive icon. To regenerate the desktop and Android icons after changing a drawing:

```sh
cd app/src-tauri/icons
npx tauri icon app-icon.json -o /tmp/omz-icons
```

Then copy the desktop sizes (`32x32.png`, `64x64.png`, `128x128.png`, `128x128@2x.png`, `icon.png`, `icon.icns`, `icon.ico`) and the `android/` folder into `app/src-tauri/icons`, and the Android mipmaps into `app/src-tauri/gen/android/app/src/main/res`. The web app's `favicon.svg`, `icons/` and `manifest.webmanifest` live in `app/public`.

## The docs site

This site uses the same system on Material for MkDocs: the palette, Inter and JetBrains Mono from `docs/assets/fonts`, hairline tables, neutral callouts and screenshots framed like raised cards. The theme is `docs/assets/stylesheets/omz.css`; `mkdocs.yml` sets `primary: custom` and `accent: custom` so the stylesheet supplies every color.
