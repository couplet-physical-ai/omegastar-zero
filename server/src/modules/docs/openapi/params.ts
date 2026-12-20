/** The path parameters of the docs operations, as utoipa listed them (`Path<…>`, read by `http.ts` at runtime). */
import { z } from "zod";

import { i32 } from "../../../core/index.ts";

const pageId = z.uuid().meta({ param: { description: "Page id" } });

/** `{id}` without a doc comment. */
export const Id = z.object({ id: z.uuid() });

/** `{key}`: a space key. */
export const SpaceKey = z.object({ key: z.string() });

/** `{id}`: a page. */
export const PageId = z.object({ id: pageId });

/** `{id}/versions/{n}`. */
export const PageVersion = z.object({ id: pageId, n: i32().meta({ param: { description: "Version number" } }) });

/** `{id}`: an attachment. */
export const AttachmentId = z.object({ id: z.uuid().meta({ param: { description: "Attachment id" } }) });

const label = z.string().meta({ param: { description: "Label" } });

/** `{name}`: a label. */
export const LabelName = z.object({ name: label });

/** `{id}/labels/{name}`. */
export const PageLabel = z.object({ id: pageId, name: label });

/** `{id}/files/{blob_id}`. */
export const PageFile = z.object({ id: pageId, blob_id: z.uuid().meta({ param: { description: "File id" } }) });
