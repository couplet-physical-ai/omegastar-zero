// The media chunks loaded on demand (and preloaded when the page is idle).
export const loadChrome = () => import("./chrome");
export const loadToolbar = () => import("./Toolbar");
export const loadPrompts = () => import("./Prompts");
export const loadLightbox = () => import("./Lightbox");
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
