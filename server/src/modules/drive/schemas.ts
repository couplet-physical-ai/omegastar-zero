/**
 * The answers of `contract/drive.md` as zod schemas for the OpenAPI document. Each one is named with `.openapi(name)`,
 * so a route that uses it adds it to `components.schemas`. Every name starts with `Drive`, because the merged document
 * keeps the first schema of a name. `satisfies` keeps each schema equal to its `model.ts` interface.
 */

import { z } from "zod";

import type {
  DriveAppToken,
  DriveComment,
  DriveCrumb,
  DriveDownloadLink,
  DriveFolderPage,
  DriveHandover,
  DriveItem,
  DriveLink,
  DriveMember,
  DrivePrincipal,
  DrivePublicItem,
  DrivePublicLink,
  DriveQuota,
  DriveSearchHit,
  DriveSettings,
  DriveShare,
  DriveSharedItem,
  DriveSpace,
  DriveStatus,
  DriveSyncInfo,
  DriveTextFile,
  DriveTrashEntry,
  DriveUpload,
  DriveVersion,
} from "./model.ts";

const time = z.string().describe("RFC 3339 UTC.");
const bytes = z.number().int().min(0);
const cursor = z.string().nullable().describe("Pass it as `cursor` for the next page; `null` on the last one.");

/** `{items, next_cursor}` of `item`, named `name`. */
export function pageOf<T extends z.ZodType>(name: string, item: T) {
  return z.object({ items: z.array(item), next_cursor: cursor }).openapi(name);
}

export const DriveQuotaSchema = z
  .object({
    total: bytes.nullable().describe("`null`: no limit."),
    used: bytes,
    remaining: bytes.nullable(),
    state: z.enum(["normal", "nearing", "critical", "exceeded"]),
  })
  .openapi("DriveQuota") satisfies z.ZodType<DriveQuota>;

export const DriveSpaceSchema = z
  .object({
    id: z.string(),
    kind: z.enum(["personal", "shared"]),
    name: z.string(),
    description: z.string().nullable(),
    root_id: z.string(),
    quota: DriveQuotaSchema,
    role: z.enum(["viewer", "editor", "manager"]).describe("Your role; manager on your own personal drive."),
    owner_id: z.string().nullable().describe("The person whose personal drive it is; `null` for shared drives."),
    created_at: time.nullable(),
    modified_at: time.nullable(),
  })
  .openapi("DriveSpace") satisfies z.ZodType<DriveSpace>;

export const DriveItemSchema = z
  .object({
    id: z.string(),
    drive_id: z.string(),
    parent_id: z.string().nullable(),
    name: z.string(),
    path: z.string().describe("Path inside the drive: `/` for the root."),
    kind: z.enum(["file", "folder"]),
    size: bytes,
    mime_type: z.string().nullable(),
    etag: z.string().nullable(),
    modified_at: time.nullable(),
    modified_by: z.string().nullable().describe("Display name of whoever changed it last."),
    can_edit: z.boolean(),
    can_share: z.boolean(),
    can_delete: z.boolean(),
    shared: z.boolean().describe("It has shares or links."),
    has_preview: z.boolean(),
    handover: z
      .object({ id: z.string(), from_name: z.string() })
      .nullable()
      .describe("Set on a hand-over folder listed in its receiver's personal drive root."),
  })
  .openapi("DriveItem") satisfies z.ZodType<DriveItem>;

export const DriveCrumbSchema = z.object({ id: z.string(), name: z.string() }).openapi("DriveCrumb") satisfies z.ZodType<DriveCrumb>;

export const DriveFolderPageSchema = z
  .object({
    items: z.array(DriveItemSchema),
    next_cursor: cursor,
    folder: DriveItemSchema,
    crumbs: z.array(DriveCrumbSchema).describe("From the drive root to `folder`."),
  })
  .openapi("DriveFolderPage") satisfies z.ZodType<DriveFolderPage>;

export const DrivePrincipalSchema = z
  .object({
    kind: z.enum(["person", "group"]),
    id: z.string().describe("OMZ person id, or People team or department id."),
    name: z.string(),
    email: z.string().nullable(),
  })
  .openapi("DrivePrincipal") satisfies z.ZodType<DrivePrincipal>;

export const DriveShareSchema = z
  .object({
    id: z.string(),
    item_id: z.string(),
    target: DrivePrincipalSchema,
    role: z.enum(["viewer", "editor"]),
    expires_at: time.nullable(),
    created_at: time.nullable(),
  })
  .openapi("DriveShare") satisfies z.ZodType<DriveShare>;

export const DriveMemberSchema = z
  .object({
    id: z.string(),
    drive_id: z.string(),
    target: DrivePrincipalSchema,
    role: z.enum(["viewer", "editor", "manager"]),
    expires_at: time.nullable(),
  })
  .openapi("DriveMember") satisfies z.ZodType<DriveMember>;

export const DriveLinkSchema = z
  .object({
    id: z.string(),
    item_id: z.string(),
    url: z.string().describe("OMZ's public link page, `<server>/drive/s/<token>`."),
    role: z.enum(["view", "edit", "upload"]),
    has_password: z.boolean(),
    expires_at: time.nullable(),
    name: z.string().nullable(),
    created_at: time.nullable(),
  })
  .openapi("DriveLink") satisfies z.ZodType<DriveLink>;

export const DriveSharedItemSchema = z
  .object({ item: DriveItemSchema, shared_by: z.string().nullable(), shared_at: time.nullable() })
  .openapi("DriveSharedItem") satisfies z.ZodType<DriveSharedItem>;

export const DriveTrashEntrySchema = z
  .object({
    id: z.string(),
    drive_id: z.string(),
    name: z.string(),
    kind: z.enum(["file", "folder"]),
    size: bytes,
    original_path: z.string(),
    deleted_at: time.nullable(),
  })
  .openapi("DriveTrashEntry") satisfies z.ZodType<DriveTrashEntry>;

export const DriveVersionSchema = z
  .object({
    id: z.string(),
    item_id: z.string(),
    size: bytes,
    modified_at: time.nullable(),
    modified_by: z.string().nullable(),
  })
  .openapi("DriveVersion") satisfies z.ZodType<DriveVersion>;

export const DriveSearchHitSchema = z
  .object({ item: DriveItemSchema, snippet: z.string().nullable().describe("Plain text around a content match.") })
  .openapi("DriveSearchHit") satisfies z.ZodType<DriveSearchHit>;

export const DriveTextFileSchema = z
  .object({
    item_id: z.string(),
    text: z.string(),
    truncated: z.boolean(),
    size: bytes,
    mime_type: z.string().nullable(),
  })
  .openapi("DriveTextFile") satisfies z.ZodType<DriveTextFile>;

export const DriveDownloadLinkSchema = z
  .object({ url: z.string().describe("`<server>/api/v1/drive/dl/<token>`, no sign-in needed."), expires_at: time })
  .openapi("DriveDownloadLink") satisfies z.ZodType<DriveDownloadLink>;

export const DriveUploadSchema = z
  .object({
    id: z.string(),
    drive_id: z.string(),
    parent_id: z.string(),
    name: z.string(),
    size: bytes,
    offset: bytes.describe("Bytes received so far; the next chunk starts here."),
    done: z.boolean(),
    item: DriveItemSchema.nullable().describe("The file, once done."),
    expires_at: time,
    created_at: time,
  })
  .openapi("DriveUpload") satisfies z.ZodType<DriveUpload>;

export const DriveCommentSchema = z
  .object({
    id: z.string(),
    item_id: z.string(),
    author_id: z.string().nullable(),
    author_name: z.string(),
    body: z.string().describe("Plain text with mentions as @[Name](person:<id>)."),
    created_at: time,
    edited_at: time.nullable(),
  })
  .openapi("DriveComment") satisfies z.ZodType<DriveComment>;

export const DriveHandoverSchema = z
  .object({
    id: z.string(),
    status: z.enum(["pending", "open", "removed"]),
    leaver_id: z.string(),
    leaver_name: z.string(),
    leaver_email: z.string().nullable(),
    receiver_id: z.string().nullable().describe("null while pending"),
    receiver_name: z.string().nullable().describe("null while pending"),
    drive_id: z.string().nullable().describe("The leaver's personal drive; null while pending when Drive has not seen it"),
    folder_id: z.string().nullable().describe("null while pending"),
    folder_name: z.string().nullable().describe("null while pending"),
    reason: z.string().nullable().describe("Why a pending hand-over waits; null otherwise"),
    created_by: z.string().nullable(),
    created_at: time,
    removed_at: time.nullable(),
  })
  .openapi("DriveHandover") satisfies z.ZodType<DriveHandover>;

export const DriveAppTokenSchema = z
  .object({
    id: z.string(),
    label: z.string().nullable(),
    created_at: time.nullable(),
    expires_at: time.nullable(),
    token: z.string().nullable().describe("Only in the answer that made it."),
  })
  .openapi("DriveAppToken") satisfies z.ZodType<DriveAppToken>;

export const DriveSyncInfoSchema = z
  .object({
    url: z.string().nullable().describe("The address to enter in the desktop and phone apps."),
    ready: z.boolean(),
    needs_domain: z.boolean(),
    username: z.string().nullable().describe("The user name for app tokens."),
  })
  .openapi("DriveSyncInfo") satisfies z.ZodType<DriveSyncInfo>;

export const DriveStatusSchema = z
  .object({
    phase: z.enum(["absent", "installing", "installed", "failed"]),
    enabled: z.boolean(),
    ready: z.boolean(),
    busy: z.boolean(),
    message: z.string().nullable(),
    image: z.string(),
    sync_url: z.string().nullable(),
    storage: z.object({
      storage_class: z.string().nullable(),
      size_gib: z.number().int(),
      used: bytes.nullable(),
      free: bytes.nullable(),
    }),
    people: z.number().int(),
    default_quota: bytes.nullable(),
  })
  .openapi("DriveStatus") satisfies z.ZodType<DriveStatus>;

export const DriveSettingsSchema = z
  .object({ default_quota: bytes.nullable(), storage_class: z.string().nullable(), size_gib: z.number().int(), backup_dir: z.string().nullable() })
  .openapi("DriveSettings") satisfies z.ZodType<DriveSettings>;

export const DrivePublicItemSchema = z
  .object({
    name: z.string(),
    kind: z.enum(["file", "folder"]),
    size: bytes,
    mime_type: z.string().nullable(),
    modified_at: time.nullable(),
    path: z.string(),
  })
  .openapi("DrivePublicItem") satisfies z.ZodType<DrivePublicItem>;

export const DrivePublicLinkSchema = z
  .object({
    name: z.string(),
    kind: z.enum(["file", "folder"]),
    role: z.enum(["view", "edit", "upload"]),
    expires_at: time.nullable(),
    items: z.array(DrivePublicItemSchema),
  })
  .openapi("DrivePublicLink") satisfies z.ZodType<DrivePublicLink>;

export const DriveSpacePageSchema = pageOf("DriveSpacePage", DriveSpaceSchema);
export const DriveMemberPageSchema = pageOf("DriveMemberPage", DriveMemberSchema);
export const DriveSharePageSchema = pageOf("DriveSharePage", DriveShareSchema);
export const DriveLinkPageSchema = pageOf("DriveLinkPage", DriveLinkSchema);
export const DriveSharedItemPageSchema = pageOf("DriveSharedItemPage", DriveSharedItemSchema);
export const DriveTrashPageSchema = pageOf("DriveTrashPage", DriveTrashEntrySchema);
export const DriveVersionPageSchema = pageOf("DriveVersionPage", DriveVersionSchema);
export const DriveSearchPageSchema = pageOf("DriveSearchPage", DriveSearchHitSchema);
export const DriveUploadPageSchema = pageOf("DriveUploadPage", DriveUploadSchema);
export const DriveCommentPageSchema = pageOf("DriveCommentPage", DriveCommentSchema);
export const DriveHandoverPageSchema = pageOf("DriveHandoverPage", DriveHandoverSchema);
export const DriveAppTokenPageSchema = pageOf("DriveAppTokenPage", DriveAppTokenSchema);
