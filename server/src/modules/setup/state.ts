//! The setup progress object served by `GET /api/setup/state` and `GET /api/setup/events`.

import { z } from "zod";
import {
  bool,
  serde,
  string,
  u8,
} from "../../core/index.ts";


/// One unit of setup work, in the order the steps run.
export type StepId =
  | "images"
  | "database"
  | "keycloak"
  | "vaultwarden"
  | "zulip"
  | "identity"
  | "passwords"
  | "chat"
  | "domain"
  | "sso"
  | "admin";

export type Phase = "images" | "database" | "services" | "bootstrap" | "domain" | "sso" | "admin" | "done";

export type Status = "pending" | "running" | "done" | "failed";

/// An input the server waits for.
export type Need = "database" | "domain" | "sso" | "admin";

const ALL_STEPS: readonly StepId[] = [
  "images",
  "database",
  "keycloak",
  "vaultwarden",
  "zulip",
  "identity",
  "passwords",
  "chat",
  "domain",
  "sso",
  "admin",
];

/// `impl StepId`.
export const StepId = {
  ALL: ALL_STEPS,

  label(id: StepId): string {
    switch (id) {
      case "images":
        return "Download service images";
      case "database":
        return "Connect the database";
      case "keycloak":
        return "Start Keycloak";
      case "vaultwarden":
        return "Start Vaultwarden";
      case "zulip":
        return "Start Zulip";
      case "identity":
        return "Set up sign-in";
      case "passwords":
        return "Set up Passwords";
      case "chat":
        return "Set up Chat";
      case "domain":
        return "Choose a domain";
      case "sso":
        return "Set up single sign-on";
      case "admin":
        return "Create the first admin";
    }
  },

  phase(id: StepId): Phase {
    switch (id) {
      case "images":
        return "images";
      case "database":
        return "database";
      case "keycloak":
      case "vaultwarden":
      case "zulip":
        return "services";
      case "identity":
      case "passwords":
      case "chat":
        return "bootstrap";
      case "domain":
        return "domain";
      case "sso":
        return "sso";
      case "admin":
        return "admin";
    }
  },
};

/// The input a person gives for this step, if it waits for one.
function need(id: StepId): Need | undefined {
  switch (id) {
    case "database":
      return "database";
    case "domain":
      return "domain";
    case "sso":
      return "sso";
    case "admin":
      return "admin";
    case "images":
    case "keycloak":
    case "vaultwarden":
    case "zulip":
    case "identity":
    case "passwords":
    case "chat":
      return undefined;
  }
}

export const Phase = {
  ALL: ["images", "database", "services", "bootstrap", "domain", "sso", "admin", "done"] as readonly Phase[],
};

export const Status = {
  ALL: ["pending", "running", "done", "failed"] as readonly Status[],

  /// Whether the step may start: it has not run yet, or its last run failed.
  startable(status: Status): boolean {
    return status === "pending" || status === "failed";
  },
};

export const Need = {
  ALL: ["database", "domain", "sso", "admin"] as readonly Need[],
};

export interface Step {
  id: StepId;
  label: string;
  status: Status;
  /// 0 to 100.
  progress: number;
  detail: string;
}

export const Step = {
  new(id: StepId): Step {
    return { id, label: StepId.label(id), status: "pending", progress: 0, detail: "" };
  },
};

export interface SetupState {
  phase: Phase;
  steps: Step[];
  needs: Need | null;
  done: boolean;
  /// Only in answers to requests that carry the setup token.
  pairing_code?: string;
}

function statusIn(steps: readonly Step[], id: StepId): Status {
  return steps.find((step) => step.id === id)?.status ?? "pending";
}

export const SetupState = {
  /// Derives `phase`, `needs` and `done` from `steps`.
  fromSteps(steps: Step[]): SetupState {
    const status = (id: StepId): Status => statusIn(steps, id);
    const unfinished = steps.find((step) => step.status !== "done");
    const phase: Phase = unfinished === undefined ? "done" : StepId.phase(unfinished.id);
    const servicesReady = StepId.ALL.filter((id) => {
      const p = StepId.phase(id);
      return p === "services" || p === "bootstrap";
    }).every((id) => status(id) === "done");
    const nextInput = StepId.ALL.filter((id) => need(id) !== undefined && status(id) !== "done").find(
      (id) => id === "database" || servicesReady,
    );
    const needs =
      nextInput !== undefined && Status.startable(status(nextInput)) ? (need(nextInput) ?? null) : null;
    return { phase, steps, needs, done: status("admin") === "done" };
  },

  step(state: SetupState, id: StepId): Step | undefined {
    return state.steps.find((step) => step.id === id);
  },

  status(state: SetupState, id: StepId): Status {
    return statusIn(state.steps, id);
  },
};

// Serde schemas, for clients of the API and the saved state

/// `StepId`'s `Deserialize` (`rename_all = "snake_case"` unit variants).
export const StepIdSchema = serde(z.enum(ALL_STEPS), { name: "StepId" });
/// `Phase`'s `Deserialize`.
export const PhaseSchema = serde(z.enum(Phase.ALL), { name: "Phase" });
/// `Status`'s `Deserialize`.
export const StatusSchema = serde(z.enum(Status.ALL), { name: "Status" });
/// `Need`'s `Deserialize`.
export const NeedSchema = serde(z.enum(Need.ALL), { name: "Need" });

/// `Step`'s `Deserialize`.
export const StepSchema = serde(
  z.object({ id: StepIdSchema, label: string(), status: StatusSchema, progress: u8(), detail: string() }),
  { name: "Step" },
);

/// `SetupState`'s `Deserialize`: `needs` reads `None` as `null`, a none `pairing_code` is left out.
export const SetupStateSchema = serde(
  z
    .object({
      phase: PhaseSchema,
      steps: z.array(StepSchema),
      needs: NeedSchema.nullish(),
      done: bool(),
      pairing_code: serde(string().nullish(), { default: true }),
    })
    .transform((fields): SetupState => {
      const state: SetupState = { phase: fields.phase, steps: fields.steps, needs: fields.needs ?? null, done: fields.done };
      if (fields.pairing_code !== undefined && fields.pairing_code !== null) state.pairing_code = fields.pairing_code;
      return state;
    }),
  { name: "SetupState" },
);
