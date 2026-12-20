// The NDA operations in Sign's OpenAPI document: each is an MCP tool and an `omzero sign nda …` command.

import { z } from "zod";

import { type OpenApiRegistry, named } from "../../../core/index.ts";
import { FIELD_KEYS } from "./body.ts";
import {
  type NdaDocument as NdaDocumentT,
  NdaCreateBodySchema,
  type NdaList as NdaListT,
  NdaKindSchema,
  type NdaPreview as NdaPreviewT,
  NdaPreviewBodySchema,
  NdaPreviewQuerySchema,
  NdaSendBodySchema,
  type NdaSent as NdaSentT,
  NdaSettingsBodySchema,
  type NdaSettingsOut as NdaSettingsT,
  type NdaStarter as NdaStarterT,
  NdaUpdateBodySchema,
} from "./routes.ts";

const jsonOf = (schema: z.ZodType) => ({ "application/json": { schema } });
const body = (schema: z.ZodType) => ({ body: { content: jsonOf(schema), required: true } });

/** Registers the NDA schemas and operations; `document` is Sign's `Document` schema. */
export function registerNda(registry: OpenApiRegistry, document: z.ZodType): void {
  const S_Kind = named(registry, "NdaKind", NdaKindSchema);
  const S_FieldKey = registry.register("NdaFieldKey", z.enum(FIELD_KEYS as [string, ...string[]]).describe("A fill-in field."));
  const S_Create = registry.register("NdaCreateBody", NdaCreateBodySchema);
  const S_Update = registry.register("NdaUpdateBody", NdaUpdateBodySchema);
  const S_PreviewBody = registry.register("NdaPreviewBody", NdaPreviewBodySchema);
  const S_Send = registry.register("NdaSendBody", NdaSendBodySchema);
  const S_SettingsBody = registry.register("NdaSettingsBody", NdaSettingsBodySchema);

  const S_Starter = registry.register(
    "NdaStarter",
    z
      .object({
        id: z.string(),
        title: z.string(),
        work: z.string(),
        license: z.string(),
        license_url: z.string(),
        attribution: z.string(),
        source_url: z.string(),
        files: z.array(z.object({ name: z.string(), role: z.string(), url: z.string(), sha256: z.string() })),
      })
      .describe("The openly licensed text a document came from, as published.") satisfies z.ZodType<NdaStarterT>,
  );

  const S_Document = registry.register(
    "NdaDocument",
    z
      .object({
        kind: S_Kind,
        title: z.string(),
        html: z.string().describe('The wording as HTML; each fill-in field is `<span data-field="key"></span>`.'),
        fields: z.array(S_FieldKey).describe("The fill-in fields the wording uses."),
        starter: S_Starter.nullable().describe("The starter the wording came from; null for your own wording."),
        modified: z.boolean().describe("Whether the wording differs from its starter."),
        version: z.number().int(),
        updated_by: z.string().nullable(),
        created_at: z.string(),
        updated_at: z.string(),
      })
      .describe("An NDA (one-way) or MNDA (mutual) document.") as z.ZodType<NdaDocumentT>,
  );

  const S_List = registry.register(
    "NdaList",
    z
      .object({
        items: z.array(S_Document),
        fields: z.array(z.object({ key: S_FieldKey, label: z.string() })).describe("Every fill-in field."),
      })
      .describe("The NDA documents and the fill-in fields.") as z.ZodType<NdaListT>,
  );

  const S_Settings = registry.register(
    "NdaSettings",
    z
      .object({
        company: z.string().nullable(),
        signer_name: z.string().nullable(),
        signer_email: z.string().nullable(),
        company_default: z.string().nullable().describe("The workspace name, used when company is unset."),
      })
      .describe("Our company and our signer on NDAs.") satisfies z.ZodType<NdaSettingsT>,
  );

  const S_Preview = registry.register(
    "NdaPreview",
    z
      .object({
        pdf_base64: z.string(),
        pages: z.number().int(),
        fields: z.array(
          z.object({
            party: z.string().describe("`us` or `counterparty`."),
            type: z.enum(["signature", "name", "title", "email", "date"]),
            page: z.number().int(),
            x: z.number(),
            y: z.number(),
            width: z.number(),
            height: z.number(),
          }),
        ),
      })
      .describe("The preview PDF in base64, its page count and where each signer's field lands.") satisfies z.ZodType<NdaPreviewT>,
  );

  const S_Sent = registry.register(
    "NdaSent",
    z
      .object({
        document_id: z.string(),
        kind: S_Kind,
        title: z.string(),
        html: z.string(),
        values: z.record(z.string(), z.string()),
        starter: z.string().nullable(),
        modified: z.boolean(),
        version: z.number().int(),
        pages: z.number().int(),
        pdf_sha256: z.string(),
        sent_by: z.string(),
        sent_at: z.string(),
      })
      .describe("The frozen copy of a sent NDA: wording and values exactly as sent.") as z.ZodType<NdaSentT>,
  );

  const S_SendResult = registry.register(
    "NdaSendResult",
    z.object({ document: document, sent: S_Sent }).describe("The Sign document that went out, and its frozen copy."),
  );

  const Kind = z.object({ kind: S_Kind.openapi({ param: { description: "`nda` or `mnda`" } }) });
  const DocumentId = z.object({ id: z.string().openapi({ param: { description: "Document id" } }) });

  registry.registerPath({
    method: "get",
    path: "/api/v1/sign/nda",
    tags: ["sign"],
    summary: "List the NDA and MNDA documents",
    description:
      "Lists the one-way NDA and the mutual MNDA documents with their wording as HTML, the fill-in fields each uses, whether it came from a shipped starter and whether it was changed.",
    operationId: "sign.nda_list",
    responses: { "200": { description: "The documents", content: jsonOf(S_List) } },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/sign/nda",
    tags: ["sign"],
    summary: "Create the NDA or MNDA document",
    description:
      "Creates the NDA or MNDA document after it was deleted (admin): from the starter that ships with OMZ, or with your own wording as HTML when html is given.",
    operationId: "sign.nda_create",
    request: body(S_Create),
    responses: { "201": { description: "The document", content: jsonOf(S_Document) } },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/sign/nda/{kind}",
    tags: ["sign"],
    summary: "Show the NDA or MNDA wording",
    description:
      'Shows one document\'s wording as HTML. Fill-in fields are <span data-field="key"></span> with keys counterparty_name, counterparty_company, counterparty_email, effective_date, our_signer and our_company.',
    operationId: "sign.nda_get",
    request: { params: Kind },
    responses: { "200": { description: "The document", content: jsonOf(S_Document) } },
  });

  registry.registerPath({
    method: "patch",
    path: "/api/v1/sign/nda/{kind}",
    tags: ["sign"],
    summary: "Change the NDA or MNDA wording",
    description:
      'Changes the title or the wording (admin). html takes paragraphs, headings, lists, tables, bold, italic, underline, links, <span data-field="key"></span>, <div data-signatures=""></div> and <div data-page-break=""></div>. Documents already sent keep their own copy.',
    operationId: "sign.nda_update",
    request: { params: Kind, ...body(S_Update) },
    responses: { "200": { description: "The document", content: jsonOf(S_Document) } },
  });

  registry.registerPath({
    method: "delete",
    path: "/api/v1/sign/nda/{kind}",
    tags: ["sign"],
    summary: "Delete the NDA or MNDA document",
    description:
      "Deletes the NDA or MNDA document (admin), so nobody can send it until it is created again. Documents already sent and their copies stay in Sign.",
    operationId: "sign.nda_delete",
    request: { params: Kind },
    responses: { "204": { description: "Deleted" } },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/sign/nda/{kind}/reset",
    tags: ["sign"],
    summary: "Reset the NDA or MNDA to the starter",
    description:
      "Replaces the title and wording with the starter that ships with OMZ (admin), creating the document if it was deleted. Your changes are lost; documents already sent keep their copy.",
    operationId: "sign.nda_reset",
    request: { params: Kind },
    responses: { "200": { description: "The document", content: jsonOf(S_Document) } },
    "x-omz-destructive": true,
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/sign/nda/{kind}/preview",
    tags: ["sign"],
    summary: "Preview the NDA or MNDA as a PDF",
    description:
      "Renders the PDF as it will be sent: the saved wording, or html when given, filled with values and sample values. Answers the PDF, or JSON with pdf_base64, pages and field positions when encoding is base64.",
    operationId: "sign.nda_preview",
    request: { params: Kind, query: NdaPreviewQuerySchema, ...body(S_PreviewBody) },
    responses: {
      "200": {
        description: "The PDF",
        content: {
          "application/pdf": { schema: z.string().openapi({ format: "binary" }) },
          "application/json": { schema: S_Preview },
        },
      },
    },
    "x-omz-read-only": true,
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/sign/nda/{kind}/send",
    tags: ["sign"],
    summary: "Send the NDA or MNDA in one click",
    description:
      "Fills the fields with the counterparty's name, email and company, renders the PDF, places signature, name, title, email and date fields for each signer and sends it. The NDA is signed by the counterparty; the MNDA by our signer and the counterparty.",
    operationId: "sign.nda_send",
    request: { params: Kind, ...body(S_Send) },
    responses: { "201": { description: "The document sent", content: jsonOf(S_SendResult) } },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/sign/nda-settings",
    tags: ["sign"],
    summary: "Show our company and signer for NDAs",
    description:
      "Shows what NDAs fill in for our side: our company (the workspace name when unset) and our signer (the person sending when unset).",
    operationId: "sign.nda_settings_get",
    responses: { "200": { description: "The settings", content: jsonOf(S_Settings) } },
  });

  registry.registerPath({
    method: "put",
    path: "/api/v1/sign/nda-settings",
    tags: ["sign"],
    summary: "Set our company and signer for NDAs",
    description:
      "Sets our company and our signer for NDAs (admin). Leave company empty to use the workspace name, and the signer empty so the person sending signs; a signer needs both name and email.",
    operationId: "sign.nda_settings_set",
    request: body(S_SettingsBody),
    responses: { "200": { description: "The settings", content: jsonOf(S_Settings) } },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/sign/documents/{id}/nda",
    tags: ["sign"],
    summary: "Show the copy of an NDA as it was sent",
    description:
      "Shows the frozen copy OMZ kept of a document sent as an NDA or MNDA: the wording and values exactly as sent, its version, page count and the PDF's SHA-256. Later edits never change it.",
    operationId: "sign.nda_sent_get",
    request: { params: DocumentId },
    responses: { "200": { description: "The copy", content: jsonOf(S_Sent) } },
  });
}
