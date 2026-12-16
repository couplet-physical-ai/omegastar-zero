export {
  schemaJson,
  SCHEMA_VERSION,
  FRAGMENT,
  BLOCK_ID_ATTR,
  BLOCK_ID_RE,
  BLOCK_ID_TYPES,
  nodeSpec,
  markSpec,
  defaultAttrs,
  newBlockId,
} from "./spec";
export type { AttrSpec, AttrType, DocSchemaJson, MarkSpecJson, NodeSpecJson } from "./spec";
export { attrError, buildPmSchema, pmSchema, urlAllowed } from "./pm";
export { markAttrs, nodeAttrs } from "./check";
export { MARK_NAMES, NODE_NAMES } from "./types";
export type * from "./types";
