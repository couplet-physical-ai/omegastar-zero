# 18-emoticons-dates-placeholders

- `ac:emoticon` with `ac:emoji-fallback` (a Unicode emoji) → `emoji` node (or the character as text) using the
  fallback; `ac:emoji-shortname` kept as the emoji name.
- Classic `ac:emoticon ac:name` without emoji attrs → fixed map: `tick` ✅, `cross` ❌, `warning` ⚠️,
  `information` ℹ️, `smile` 🙂, `sad` 🙁, `thumbs-up` 👍, `thumbs-down` 👎, `light-on` 💡, `light-off`,
  `yellow-star` ⭐, `red-star`, `green-star`, `blue-star` (no emoji attrs) ⭐, `question` ❓, `plus` ➕, `minus` ➖,
  `heart` ❤️, `broken-heart` 💔, `laugh` 😄, `wink` 😉, `cheeky` 😛. Unknown name → text `:<name>:` + `lossy`.
- Custom emoji (fallback is a `:shortname:`, id is a uuid) → text `:widget-parrot:` + `lossy` note `emoji.custom`.
- `time datetime` → `date` inline node; `time` without `datetime` → dropped + `invalid` note.
- `ac:placeholder` (template instruction text, invisible when viewing) → dropped; an empty paragraph left behind
  is dropped too. `ac:type="mention"` placeholders likewise.
- `ac:inline-comment-marker ac:ref` → marks the anchored text: text kept; the marker range becomes the inline
  comment anchor for the Confluence inline comment whose `inline_marker_ref` matches (model `Comment`). Marks
  inside the marker (`strong`) are kept. Markers in table cells work the same.
