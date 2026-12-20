/**
 * What the Drive module's OpenAPI fragment needs for live files. The socket (`GET /items/{id}/live`) is not
 * an operation, as Docs' page sockets are not: agents edit files through `drive.files_replace`.
 */

import { z } from "zod";

import { DriveItemSchema } from "../schemas.ts";

/** The answer of `drive.live_save`. */
export const DriveLiveSaveSchema = z
  .object({
    saved: z.boolean().describe("The file has a new version with the room's content."),
    item: DriveItemSchema.nullable().describe("The file after the save."),
    copy: DriveItemSchema.nullable().describe(
      "Set when the file had changed outside the room: the room's content, kept as a copy file named for you (the file itself is left as it is, and the room starts over from it).",
    ),
  })
  .openapi("DriveLiveSave");
