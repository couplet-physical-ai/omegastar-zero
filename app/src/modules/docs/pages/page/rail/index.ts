// The page's right rail (Outline, Comments, History, Info) and its remembered state. The fake server routes for
// tests live in ./fakePage.ts (never imported by the app).
export { PageRail, DRAWER_BELOW, type PageRailProps } from "./PageRail";
export { useRailState, railId, rememberedRail, resetRailState, RAIL_TABS, type RailSetter, type RailTab } from "./railState";
export { accessSentence, whoCanSee } from "./access";
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
