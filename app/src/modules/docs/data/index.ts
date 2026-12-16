// Docs' data layer: typed API, cache, events, live documents. Lazy chunks import from here; the shell never does.
export * from "./types";
export { docsApi, paths, qs, type DocsApi } from "./client";
export { DocsCache, mutate, type KeyMatch } from "./cache";
export { cache, docs, docsTransport, events, setDocsTransport, syncOwner } from "./store";
export { useDocsEvent, useDocsEvents, useDocsQuery, useMe, usePage, useRecent, useSpace, useSpaces, useStarred, useTree, type QueryState } from "./hooks";
export { ancestorsOf, childrenOf, indexTree, isWithin, positionBetween, visibleRows, type Row, type TreeIndex } from "./tree";
export { acquireLiveDoc, nudgeLiveDocs, releaseAllLiveDocs, type LiveDoc } from "./liveDoc";
export { FRAGMENT, LiveProvider, TERMINAL, type LiveState, type LiveStatus } from "./live";
export * from "./actions";
