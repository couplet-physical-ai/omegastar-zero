export type AccessLevel = "read" | "write";

export interface RequestDialogState {
  open: boolean;
  slug: string | null;
  level: AccessLevel;
  reason: string;
}

export type RequestDialogAction =
  | { type: "open"; slug: string }
  | { type: "close" }
  | { type: "level"; level: AccessLevel }
  | { type: "reason"; reason: string };

export const initialRequestDialogState: RequestDialogState = {
  open: false,
  slug: null,
  level: "read",
  reason: "",
};

export function requestDialogReducer(
  state: RequestDialogState,
  action: RequestDialogAction,
): RequestDialogState {
  switch (action.type) {
    case "open":
      return { open: true, slug: action.slug, level: "read", reason: "" };
    case "close":
      return initialRequestDialogState;
    case "level":
      return { ...state, level: action.level };
    case "reason":
      return { ...state, reason: action.reason };
  }
}
