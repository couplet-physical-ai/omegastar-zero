# 25-include (view fixture)

- `excerpt-include` of `09-excerpt-include` (default excerpt) → `include` node with the excerpt's block.
- `view.html` shows the target's excerpt inline. The include is checked, never excluded: the target is in the
  export, so the page's text gets the target's excerpt ("The Zorblax sprocket is a 24-tooth aluminium drive
  part.") and recall = 1.0. Without the target it would show as missing words.
