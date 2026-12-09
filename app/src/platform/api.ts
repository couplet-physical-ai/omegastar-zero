// Typed calls for `/api/v1/platform/*` and the generated `/api/v1/x/<slug>` routes, all through the app's API client.
import { api } from "../api/client";
import { buildListQuery, type ListState } from "./query";
import type {
  ApiDetail,
  ApiRecord,
  ApiSpec,
  ApiSummary,
  ApiValidation,
  BatchOp,
  Collection,
  Layout,
  LayoutInputs,
  Overlay,
  OverlayPut,
  Page,
  PlatformSettings,
  PluginIngest,
  PluginPatch,
  PluginPut,
  PluginSummary,
} from "./types";

const BASE = "/api/v1/platform";
const enc = encodeURIComponent;

// ---------- config APIs ----------

export const listApis = () => api.get<ApiSummary[]>(`${BASE}/apis`);
export const getApi = (slug: string) => api.get<ApiDetail>(`${BASE}/apis/${enc(slug)}`);
export const saveApi = (spec: ApiSpec, note?: string) => api.put<ApiDetail>(`${BASE}/apis/${enc(spec.slug)}`, { spec, note });
export const validateApi = (spec: ApiSpec) => api.post<ApiValidation>(`${BASE}/apis/validate`, { spec });
export const archiveApi = (slug: string) => api.del<void>(`${BASE}/apis/${enc(slug)}`);
export const apiOpenapi = (slug: string) => api.get<Record<string, unknown>>(`${BASE}/apis/${enc(slug)}/openapi.json`);
export const apiTypes = (slug: string) => api.get<string>(`${BASE}/apis/${enc(slug)}/types.ts`);

// ---------- records ----------

const xPath = (slug: string, collection: string) => `/api/v1/x/${enc(slug)}/${enc(collection)}`;

export const listRecords = (slug: string, collection: string, c: Collection, state: ListState) =>
  api.get<Page<ApiRecord>>(xPath(slug, collection), buildListQuery(c, state));
export const getRecord = (slug: string, collection: string, id: string) =>
  api.get<ApiRecord>(`${xPath(slug, collection)}/${enc(id)}`);
export const createRecord = (slug: string, collection: string, body: Record<string, unknown>) =>
  api.post<ApiRecord>(xPath(slug, collection), body);
export const updateRecord = (slug: string, collection: string, id: string, patch: Record<string, unknown>) =>
  api.patch<ApiRecord>(`${xPath(slug, collection)}/${enc(id)}`, patch);
export const deleteRecord = (slug: string, collection: string, id: string) =>
  api.del<void>(`${xPath(slug, collection)}/${enc(id)}`);
export const batch = (slug: string, ops: BatchOp[]) => api.post<{ results: unknown[] }>(`/api/v1/x/${enc(slug)}/_batch`, { ops });

// ---------- layout ----------

export const layoutInputs = () => api.get<LayoutInputs>(`${BASE}/layout`);
export const layoutResolved = () => api.get<Layout>(`${BASE}/layout/resolved`);
export const layoutBase = () => api.get<Layout>(`${BASE}/layout/base`);
export const listOverlays = () => api.get<Overlay[]>(`${BASE}/layout/overlays`);
export const getOverlay = (slug: string) => api.get<Overlay>(`${BASE}/layout/overlays/${enc(slug)}`);
export const putOverlay = (slug: string, body: OverlayPut) => api.put<Overlay>(`${BASE}/layout/overlays/${enc(slug)}`, body);
export const deleteOverlay = (slug: string) => api.del<void>(`${BASE}/layout/overlays/${enc(slug)}`);

// ---------- plugins ----------

export const listPlugins = () => api.get<PluginSummary[]>(`${BASE}/plugins`);
export const getPlugin = (id: string) => api.get<PluginSummary>(`${BASE}/plugins/${enc(id)}`);
export const putPlugin = (id: string, meta: PluginPut) => api.put<PluginSummary>(`${BASE}/plugins/${enc(id)}`, meta);
export const patchPlugin = (id: string, patch: PluginPatch) => api.patch<PluginSummary>(`${BASE}/plugins/${enc(id)}`, patch);
export const deletePlugin = (id: string) => api.del<void>(`${BASE}/plugins/${enc(id)}`);
export const addPluginFromUrl = (id: string, url: string) =>
  api.post<PluginIngest>(`${BASE}/plugins/${enc(id)}/versions`, { url });
export const uploadPluginBundle = (id: string, file: Blob) =>
  api.upload<PluginIngest>(`${BASE}/plugins/${enc(id)}/versions`, file, "bundle");

// ---------- settings ----------

export const getSettings = () => api.get<PlatformSettings>(`${BASE}/settings`);
export const patchSettings = (patch: Partial<PlatformSettings>) => api.patch<PlatformSettings>(`${BASE}/settings`, patch);
