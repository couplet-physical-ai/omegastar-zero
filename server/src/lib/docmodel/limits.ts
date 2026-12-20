// Limits live here.
// Library modules form cycles (validate → repair → markdown → validate, …).
// Top-level constants that depend on limits should import them directly from this module.
// A cycle can expose them too early.

/** Deepest nesting a document may have. */
export const MAX_DEPTH = 48;
/** Most nodes a document may hold. */
export const MAX_NODES = 250_000;
/** Most text bytes a document may hold. */
export const MAX_TEXT = 16 << 20;
/** Most cells a table may hold. */
export const MAX_TABLE_CELLS = 20_000;
/** Most levels below a block the server deletes. */
export const MAX_YJS_DELETE_DEPTH = 128;
/**
 * Most elements an HTML read may build, counting those the HTML5 algorithm adds.
 * HTML past it is refused with `too_large`.
 */
export const MAX_HTML_ELEMENTS = 1_000_000;
