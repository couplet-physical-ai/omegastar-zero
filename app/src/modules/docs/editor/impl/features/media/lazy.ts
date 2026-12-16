// The media chunks loaded on demand (and preloaded when the page is idle).
export const loadChrome = () => import("./chrome");
export const loadToolbar = () => import("./Toolbar");
export const loadPrompts = () => import("./Prompts");
export const loadLightbox = () => import("./Lightbox");
