// Typed calls for `/api/v1/platform/*` and the generated `/api/v1/x/<slug>` routes, all through the app's API client.
import { api } from "../api/client";
import { buildQuery, type ListState } from "./query";
import type {
  ApiDetail,
  ApiRecord,
  ApiSpec,
  ApiValidation,
  BatchOp,
  Layout,
  LayoutInputs,
  Overlay,
  OverlayPut,
  Page,
  PluginIngest,
  PluginPatch,
  PluginPut,
  PluginSummary,
  QueryBody,
  Saved,
  Setting,
} from "./types";

const BASE = "/api/v1/platform";
const enc = encodeURIComponent;


export const listApis = async (): Promise<ApiDetail[]> => {
  const out: ApiDetail[] = [];
  let cursor: string | null = null;
  do {
    const page: Page<ApiDetail> = await api.get<Page<ApiDetail>>(`${BASE}/apis`, { limit: 200, cursor });
    out.push(...page.items);
    cursor = page.next_cursor;
  } while (cursor);
  return out;
};
export const getApi = (slug: string) => api.get<ApiDetail>(`${BASE}/apis/${enc(slug)}`);
export const createApi = (slug: string, spec: ApiSpec, note = "") => api.post<Saved>(`${BASE}/apis`, { slug, spec, note });
export const updateApi = (slug: string, spec: ApiSpec, revision: number, drop: string[] = [], note = "") =>
  api.put<Saved>(`${BASE}/apis/${enc(slug)}`, { spec, note, revision, drop });
export const validateApi = (slug: string, spec: ApiSpec, drop: string[] = []) =>
  api.post<ApiValidation>(`${BASE}/apis/_validate`, { slug, spec, drop });
export const archiveApi = (slug: string) => api.del<void>(`${BASE}/apis/${enc(slug)}`);
export const purgeApi = (slug: string) => api.del<void>(`${BASE}/apis/${enc(slug)}?mode=purge`);
export const apiOpenapi = (slug: string) => api.get<Record<string, unknown>>(`${BASE}/apis/${enc(slug)}/openapi.json`);
export const apiTypes = (slug: string) => api.get<string>(`${BASE}/apis/${enc(slug)}/types.ts`);


const xPath = (slug: string) => `/api/v1/x/${enc(slug)}`;

export const queryRecords = (slug: string, body: QueryBody) => api.post<Page<ApiRecord>>(`${xPath(slug)}/_query`, body);
export const listRecords = (slug: string, spec: ApiSpec, state: ListState) => queryRecords(slug, buildQuery(spec, state));
export const getRecord = (slug: string, id: string) => api.get<ApiRecord>(`${xPath(slug)}/${enc(id)}`);
export const createRecord = (slug: string, body: Record<string, unknown>) => api.post<ApiRecord>(xPath(slug), body);
export const updateRecord = (slug: string, id: string, patch: Record<string, unknown>) => api.patch<ApiRecord>(`${xPath(slug)}/${enc(id)}`, patch);
export const deleteRecord = (slug: string, id: string) => api.del<void>(`${xPath(slug)}/${enc(id)}`);
export const batch = (slug: string, ops: BatchOp[], note?: string) =>
  api.post<{ results: { op: string; item: ApiRecord | null }[] }>(`${xPath(slug)}/_batch`, note ? { ops, note } : { ops });


export const layoutInputs = () => api.get<LayoutInputs>(`${BASE}/layout`);
export const layoutResolved = () => api.get<Layout>(`${BASE}/layout/resolved`);
export const layoutBase = () => api.get<Layout>(`${BASE}/layout/base`);
export const listOverlays = async () => (await api.get<{ items: Overlay[] }>(`${BASE}/layout/overlays`)).items;
export const getOverlay = (slug: string) => api.get<Overlay>(`${BASE}/layout/overlays/${enc(slug)}`);
export const putOverlay = (slug: string, body: OverlayPut) => api.put<Overlay>(`${BASE}/layout/overlays/${enc(slug)}`, body);
export const deleteOverlay = (slug: string) => api.del<void>(`${BASE}/layout/overlays/${enc(slug)}`);


export const listPlugins = async () => (await api.get<{ items: PluginSummary[] }>(`${BASE}/plugins`)).items;
export const getPlugin = (id: string) => api.get<PluginSummary>(`${BASE}/plugins/${enc(id)}`);
export const putPlugin = (id: string, meta: PluginPut) => api.put<PluginSummary>(`${BASE}/plugins/${enc(id)}`, meta);
export const patchPlugin = (id: string, patch: PluginPatch) => api.patch<PluginSummary>(`${BASE}/plugins/${enc(id)}`, patch);
export const deletePlugin = (id: string) => api.del<void>(`${BASE}/plugins/${enc(id)}`);
export const addPluginFromUrl = (id: string, url: string) =>
  api.post<PluginIngest>(`${BASE}/plugins/${enc(id)}/versions`, { url });
export const uploadPluginBundle = (id: string, file: Blob) =>
  api.upload<PluginIngest>(`${BASE}/plugins/${enc(id)}/versions`, file, "bundle");
/** Deletes one version; the server refuses the current one with `409 version_current`. */
export const deletePluginVersion = (id: string, version: string) => api.del<void>(`${BASE}/plugins/${enc(id)}/versions/${enc(version)}`);


export const listSettings = () => api.get<Page<Setting>>(`${BASE}/settings`);
export const putSetting = (key: string, value: unknown) => api.put<Setting>(`${BASE}/settings/${enc(key)}`, { value });
