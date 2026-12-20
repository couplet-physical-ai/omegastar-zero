import type { CrmEngine } from "./engine.ts";
export type CrmState = "ready" | "installing" | "off" | "unreachable";
export interface CrmProvider { state(): Promise<CrmState>; engine(): Promise<CrmEngine | null> }
let current: CrmProvider = { state: async () => "off", engine: async () => null };
export function setCrmProvider(p: CrmProvider): void { current = p; }
export function crmProvider(): CrmProvider { return current; }
