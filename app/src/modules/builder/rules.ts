// The Builder forms' field rules. They mirror the server, which stays the source of truth.
// - APIs: `ApiSpec::issues`, `field_issues`, `is_slug` and `is_field_name` in `crates/omz-platform/src/apis/spec.rs`,
//   with `MAX_SLUG`, `MAX_FIELDS`, `MAX_FIELD_NAME` and a title of 1-200 characters. Also `create` in `apis/manage.rs`.
// - Plugins: `put` and `is_plugin_id` in `crates/omz-platform/src/plugins/`. A plugin's name must not be blank.
// - Layouts: `put_overlay`, `is_overlay_slug` and `check_node` in `crates/omz-platform/src/layout/`,
//   with `is_node_id` in `resolve.rs`.
// `rules.test.ts` reads those files and fails when a limit here drifts from them.
import type { ApiSpec } from "../../platform/types";
import type { FieldRule } from "../../ui";
import { fieldIssues, SLUG } from "./specEdit";

export const MAX_API_TITLE = 200;

export const apiTitle: FieldRule = { label: "Title", required: true, maxLength: MAX_API_TITLE };

/** A new API's slug: the server's pattern, and not one already in use. */
export const apiSlug = (taken: readonly string[]): FieldRule => ({
  label: "Slug",
  required: true,
  pattern: SLUG,
  message: "Use 1-30 lowercase letters, digits or dashes, starting with a letter.",
  check: (value) => (typeof value === "string" && taken.includes(value.trim()) ? "That slug is taken." : null),
});

/** Plugin ids: two to four dot-separated parts, e.g. `acme.board`. */
export const PLUGIN_ID = /^[a-z0-9]+(\.[a-z0-9][a-z0-9-]{0,40}){1,3}$/;

export const pluginId: FieldRule = {
  label: "Plugin id",
  required: true,
  pattern: PLUGIN_ID,
  message: "Use 2-4 dot-separated lowercase parts, such as acme.board.",
};

/** A layout overlay's slug (`is_overlay_slug`): what `slugify` makes of a layer's name must fit and be free. */
export const OVERLAY_SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function overlaySlugProblem(slug: string, taken: readonly string[]): string | null {
  if (!OVERLAY_SLUG.test(slug) || slug.startsWith("person-")) return "Pick a name that starts with a letter or digit and does not start with person.";
  return taken.includes(slug) ? "A layer with that name exists." : null;
}

/** A layout node id (`is_node_id`), as a page or space gets it from its title. */
export const NODE_ID = /^[a-z0-9][a-z0-9._:/~-]{0,127}$/;

/**
 * The field list of a spec: what the editor can tell before the server does (`fieldIssues`). An API needs at least
 * one field, so the list says Required; an empty list is an object, which `check` still sees.
 */
export const apiFields: FieldRule = {
  label: "Fields",
  required: true,
  check: (value) => {
    const issues = fieldIssues({ title: "", fields: (value ?? {}) as ApiSpec["fields"] });
    return issues.length > 0 ? issues.join(" ") : null;
  },
};
