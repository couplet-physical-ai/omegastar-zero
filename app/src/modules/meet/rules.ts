// The Meetings form's field rules. They mirror the server, which stays the source of truth:
// `crates/omz-meet/src/handlers.rs` (`MAX_TITLE`, `title`, `check_times`, `create_room`). `rules.test.ts` reads that
// file and fails when a limit here drifts from it.
import type { FormRules } from "../../ui";
import { fromLocalInput } from "./state";

export const MAX_TITLE = 200;

export interface StartValues {
  title: string;
  /** A `datetime-local` value; empty to start now. */
  when: string;
  guests: boolean;
}

export const startRules: FormRules<StartValues> = {
  title: { required: true, maxLength: MAX_TITLE },
  when: { label: "Starts", check: (value) => (typeof value === "string" && fromLocalInput(value) === null ? "Enter a date and time, or leave it empty to start now." : null) },
};

/**
 * Where the server's `error.fields` land on the form: `title` is the form's own name, and both times belong to "Starts"
 * (`check_times` names `ends_at` when the end is not after the start). The form sends no `slug`, so `invalid_slug`
 * cannot come back to it.
 */
export const startServerFields = { starts_at: "when", ends_at: "when" } as const;
