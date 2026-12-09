export type SavePhase = "clean" | "dirty" | "saving" | "saved" | "error" | "conflict";

export interface SaveMachine {
  phase: SavePhase;
  version: number;
  latestVersion?: number;
}

export type SaveEvent =
  | { type: "edit" }
  | { type: "start" }
  | { type: "success"; version: number; hasNewerDraft: boolean }
  | { type: "failure" }
  | { type: "conflict"; latestVersion: number }
  | { type: "retry" }
  | { type: "use-latest" }
  | { type: "keep-mine" };

export function saveTransition(state: SaveMachine, event: SaveEvent): SaveMachine {
  switch (event.type) {
    case "edit":
      return state.phase === "conflict" ? state : { ...state, phase: "dirty" };
    case "start":
      return state.phase === "dirty" ? { ...state, phase: "saving" } : state;
    case "success":
      return { phase: event.hasNewerDraft ? "dirty" : "saved", version: event.version };
    case "failure":
      return { ...state, phase: "error" };
    case "conflict":
      return { ...state, phase: "conflict", latestVersion: event.latestVersion };
    case "retry":
      return state.phase === "error" ? { ...state, phase: "dirty" } : state;
    case "use-latest":
      return state.latestVersion === undefined ? state : { phase: "clean", version: state.latestVersion };
    case "keep-mine":
      return state.latestVersion === undefined ? state : { phase: "dirty", version: state.latestVersion };
  }
}
