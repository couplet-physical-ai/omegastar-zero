// Everything behind liveLayer.ts's import(): only DocBody's loader and tests import this file.

export { acquireLiveDoc, dropLiveDoc, heldDoc, nudgeLiveDocs, onGaveUp } from "../../data/liveDoc";
export { encodeStateVector } from "yjs";
export { toB64 } from "../../data/keptRecord";
export { unsentChanges } from "../../editor/unsent";
export { LiveStatic } from "./LiveStatic";
