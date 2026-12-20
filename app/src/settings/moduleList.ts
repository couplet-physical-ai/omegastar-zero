import { ApiError, api } from "../api/client";
import { moduleLabel } from "../modules/access/state";
import { crm } from "../modules/crm/api";
import { driveApi } from "../modules/drive/api";
import { erpApi } from "../modules/erp/api";
import { type ModuleEntry, modules as registry } from "../modules/registry";
import { signApi } from "../modules/sign/api";
import { type IconName, type Tone } from "../ui";
import { REQUIRED_MODULES, SYSTEM_MODULES, type ServerModule, moduleIcon } from "../shell/nav";

/** The registry entry whose page server module `id` gates: Builder for `platform`. */
const entryOf = (id: string, entries: readonly ModuleEntry[]): ModuleEntry | undefined =>
  entries.find((entry) => (entry.server ?? entry.id) === id);

/** The name the sidebar gives a module (Builder, not Platform); system modules by their plain name. */
export function moduleName(module: ServerModule, entries: readonly ModuleEntry[] = registry): string {
  if (module.kind === "service") return module.name;
  const entry = entryOf(module.id, entries);
  if (entry) return entry.name;
  return SYSTEM_MODULES.has(module.id) ? moduleLabel(module.id) : module.name;
}

/** What each built-in module does, in one line. */
const DESCRIPTIONS: Readonly<Record<string, string>> = {
  tasks: "Projects, boards and the tasks on them",
  chat: "Channels and direct messages",
  docs: "Pages the team writes and edits together",
  drive: "Files and folders, shared with people or by link",
  meet: "Video calls with people on this server",
  erp: "Purchases, bills, invoices and payments",
  expenses: "Receipts, spending and reimbursements",
  crm: "Companies, people and deals",
  sign: "Documents and NDAs sent out for signature",
  people: "The directory, teams, departments and org chart",
  connections: "Outside services people ask to use",
  passwords: "Passwords kept in encrypted vaults",
  proxmox: "Live view of your Proxmox clusters and hosts",
  access: "Who can sign in and what each role may do",
  platform: "Custom data, APIs and layout",
  audit: "A record of who changed what",
  mcp: "Agent access over MCP at /mcp",
  mentions: "Mention people and pages with @",
  notify: "Inbox and push notifications",
  ui: "The sidebar's default and each person's own",
  services: "Runs service modules next to the server",
};

/** One line on what a module does; a service module's comes from its manifest, when the server sent it. */
export function moduleDescription(module: ServerModule, manifest?: string): string {
  if (module.kind === "service") return manifest?.trim() || "Service module";
  return DESCRIPTIONS[module.id] ?? "Built in";
}

/** What `GET /api/v1/services` says of one installed service module; `omzero modules get` reads the same. */
export interface ServiceFacts {
  description: string;
  version: string;
  status: string;
  /** What the last install, update or health check noticed. */
  detail: string;
  /** Where it was installed from (`url`, `image`, or `inline` for a manifest sent in the request); null when not said. */
  source: { kind: string; value?: string } | null;
}

/** A service module's status words, as `omzero modules get` names them, with the tone each reads in. */
export const SERVICE_STATUS: Readonly<Record<string, { label: string; tone: Tone }>> = {
  installing: { label: "installing", tone: "info" },
  running: { label: "running", tone: "ok" },
  unhealthy: { label: "unhealthy", tone: "warn" },
  stopped: { label: "stopped", tone: "neutral" },
  failed: { label: "failed", tone: "error" },
};

/** The installed service modules by id, from the list the server answers; entries it cannot read are left out. */
export function serviceFacts(items: readonly unknown[]): Record<string, ServiceFacts> {
  const found: Record<string, ServiceFacts> = {};
  for (const item of items) {
    if (typeof item !== "object" || item === null) continue;
    const { id, description, version, status, detail, source } = item as Record<string, unknown>;
    if (typeof id !== "string") continue;
    const from = typeof source === "object" && source !== null ? (source as { kind?: unknown; value?: unknown }) : null;
    found[id] = {
      description: typeof description === "string" ? description : "",
      version: typeof version === "string" ? version : "",
      status: typeof status === "string" ? status : "",
      detail: typeof detail === "string" ? detail : "",
      source: typeof from?.kind === "string" ? { kind: from.kind, ...(typeof from.value === "string" ? { value: from.value } : {}) } : null,
    };
  }
  return found;
}

/** Glyphs for modules the sidebar never shows; the rest use the sidebar's. */
const SYSTEM_ICONS: Readonly<Record<string, IconName>> = { mentions: "user", ui: "menu", audit: "clock" };

/** A module's glyph: the sidebar's for its page (Builder's grid for `platform`), a box for a service module. */
export function moduleGlyph(module: ServerModule, entries: readonly ModuleEntry[] = registry): IconName {
  if (module.kind === "service") return "box";
  return SYSTEM_ICONS[module.id] ?? moduleIcon(entryOf(module.id, entries)?.id ?? module.id);
}

/** Registry pages that wait below the rest: admin-only ones and the ones the app needs to run. */
const aside = (entry: ModuleEntry): boolean => entry.admin === true || REQUIRED_MODULES.has(entry.server ?? entry.id);

export interface ModuleGroups {
  /** Modules with a page in the sidebar, in the sidebar's order. */
  pages: ServerModule[];
  /** Required, admin-only and behind-the-scenes modules. */
  system: ServerModule[];
  /** Service modules, in the server's order. */
  services: ServerModule[];
  /** The `services` module, whose switch lets the server run service modules. */
  hosting: ServerModule | undefined;
}

/**
 * Splits the server's modules the way Settings lists them.
 * Pages follow the registry (the sidebar's order), then any other built-in page by name.
 * Required and admin-only pages come next under system, in registry order,
 * then the modules without a page by name. Setup is never listed.
 */
export function groupModules(list: readonly ServerModule[], entries: readonly ModuleEntry[] = registry): ModuleGroups {
  const builtIn = list.filter((module) => module.kind !== "service" && module.id !== "setup" && module.id !== "services");
  const byName = (a: ServerModule, b: ServerModule) => moduleName(a, entries).localeCompare(moduleName(b, entries));
  const inRegistry = (keep: (entry: ModuleEntry) => boolean) =>
    entries.filter(keep).flatMap((entry) => builtIn.filter((module) => module.id === (entry.server ?? entry.id)));
  const known = (module: ServerModule) => entries.some((entry) => (entry.server ?? entry.id) === module.id);
  const extra = builtIn.filter((module) => !known(module));
  return {
    pages: [...inRegistry((entry) => !aside(entry)), ...extra.filter((module) => !SYSTEM_MODULES.has(module.id)).toSorted(byName)],
    system: [...inRegistry(aside), ...extra.filter((module) => SYSTEM_MODULES.has(module.id)).toSorted(byName)],
    services: list.filter((module) => module.kind === "service"),
    hosting: list.find((module) => module.id === "services" && module.kind !== "service"),
  };
}

/** Where a module's engine stands, as its own status route tells. */
export type EngineState = "not_installed" | "installing" | "starting" | "ready" | "stopped" | "failed" | "problem" | "unreachable";

export const ENGINE_WORDS: Readonly<Record<EngineState, { label: string; tone: Tone }>> = {
  not_installed: { label: "Not installed", tone: "neutral" },
  installing: { label: "Installing", tone: "info" },
  starting: { label: "Starting", tone: "info" },
  ready: { label: "Ready", tone: "ok" },
  stopped: { label: "Stopped", tone: "neutral" },
  failed: { label: "Install failed", tone: "error" },
  problem: { label: "Needs attention", tone: "error" },
  unreachable: { label: "Not answering", tone: "error" },
};

/** How long Settings waits before it reads an installing or starting engine again. */
export const engineTiming = { recheckMs: 10_000 };

/** States that change by themselves, so Settings reads them again after a while. */
export const PASSING: ReadonlySet<EngineState> = new Set(["installing", "starting"]);

interface TasksStatus {
  healthy: boolean;
  engine_url: string | null;
  problem: unknown;
}

const tasksState = (status: TasksStatus): EngineState => {
  if (status.healthy) return "ready";
  if (status.problem) return "problem";
  return status.engine_url === null ? "installing" : "unreachable";
};

/**
 * The modules whose engine an admin installs, each with its status route and the page that installs and runs it.
 * A route answers 404 `module_disabled` while its module is off, so only modules that are on are read.
 */
export const ENGINES: Readonly<Record<string, { open: string; read: () => Promise<EngineState> }>> = {
  tasks: { open: "/tasks", read: () => api.get<TasksStatus>("/api/v1/tasks/admin/status").then(tasksState) },
  drive: {
    open: "/drive/admin",
    read: async () => {
      const status = await driveApi.adminStatus();
      if (status.phase === "absent") return "not_installed";
      if (status.phase === "installing" || status.busy) return "installing";
      if (status.phase === "failed") return "failed";
      if (!status.enabled) return "stopped";
      return status.ready ? "ready" : "starting";
    },
  },
  erp: {
    open: "/erp",
    read: async () => {
      const info = await erpApi.info();
      if (info.configured) return "ready";
      return info.status === "error" ? "problem" : "installing";
    },
  },
  crm: {
    open: "/crm",
    read: async () => {
      const { state } = await crm.status();
      if (state === "off") return "not_installed";
      return state;
    },
  },
  sign: {
    open: "/sign/admin",
    // The admin status (Settings > Modules is for admins): the engine's own health, without sign/info's document
    // counts, which cost a sign-in to the engine.
    read: async () => {
      const status = await signApi.adminStatus();
      if (status.phase === "absent") return "not_installed";
      if (status.phase === "installing") return "installing";
      if (status.phase === "failed") return "failed";
      if (!status.enabled) return "stopped";
      if (status.problem !== null) return "problem";
      if (status.health === "ready") return "ready";
      return status.health === "starting" ? "starting" : "problem";
    },
  },
};

/** The answers that mean "no engine yet" rather than a failure. */
const NOT_INSTALLED: ReadonlySet<string> = new Set(["erp_not_installed", "sign_not_installed", "drive_not_installed"]);

/** Reads module `id`'s engine state; `null` when it has no engine or the answer says nothing certain. */
export async function readEngine(id: string): Promise<EngineState | null> {
  const engine = ENGINES[id];
  if (!engine) return null;
  try {
    const state = await engine.read();
    // A word this app does not know yet says nothing certain.
    return Object.hasOwn(ENGINE_WORDS, state) ? state : null;
  } catch (failure) {
    return failure instanceof ApiError && NOT_INSTALLED.has(failure.code) ? "not_installed" : null;
  }
}
