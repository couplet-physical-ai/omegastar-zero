// Page and inline comments (API.md §8): the rail panel, the editor's inline threads and the rail toggle's count,
// starting an inline comment (from the editor's selection menu or ⌥⌘M), and the fake server's comment routes for tests.

export { CommentsPanel, type CommentsPanelProps } from "./CommentsPanel";
export { useInlineThreads, useCommentCount, useComments, commentsKey, onCommentsWritten } from "./model";
export { startInlineComment, startInlineDraft, cancelInlineDraft, setOrphans, usePageUi } from "./store";
export { textToBody, type MentionPick } from "./body";
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
