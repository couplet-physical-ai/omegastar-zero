/**
 * The docs module's OpenAPI fragment, generated from zod: the request schemas the routes read (`openapi/requests.ts`),
 * the answers (`openapi/answers.ts`) and every operation (`openapi/paths_*.ts`), as the Rust module's utoipa
 * document had them.
 */
import { moduleOpenApi, type OpenApi } from "../../core/index.ts";
import "./openapi/paths_m3.ts";
import "./openapi/paths_pages.ts";
import "./openapi/paths_spaces.ts";
import { registry } from "./openapi/registry.ts";

/** The docs operations, with `x-omz-destructive` on the ones that overwrite or delete. */
export function openapi(): OpenApi {
  return moduleOpenApi(registry, { title: "omz-docs", description: "Omegastar Zero Docs module" });
}
