import { Tabs, type Tab } from "../../ui";

/** The module's views, each with the address it opens. */
const VIEWS: readonly (Tab & { path: string })[] = [
  { id: "directory", label: "Directory", path: "/people" },
  { id: "teams", label: "Teams", path: "/people/teams" },
  { id: "departments", label: "Departments", path: "/people/departments" },
  { id: "org-chart", label: "Org chart", path: "/people/org-chart" },
  { id: "me", label: "Edit my profile", path: "/people/me/edit" },
];

/** The view a path's first segment belongs to: a profile and Add person belong to the directory. */
export function peopleView(current: string): string {
  return VIEWS.find((view) => view.id === current && view.id !== "directory")?.id ?? "directory";
}

/** The address of a view. */
export function peopleViewPath(id: string): string {
  return VIEWS.find((view) => view.id === id)?.path ?? "/people";
}

/**
 * The views as the kit's tab strip: on a narrow screen the tabs that fit stay and the rest open from More. Picking
 * a view opens its address, also when it is the current view and a profile or Add person is open under it.
 */
export function PeopleTabs({ current, path, navigate }: { current: string; path: string; navigate: (path: string) => void }) {
  return (
    <Tabs
      className="people-subnav"
      label="People"
      tabs={VIEWS}
      value={peopleView(current)}
      onChange={(id) => {
        const next = peopleViewPath(id);
        if (next !== path.replace(/\/$/, "")) navigate(next);
      }}
    />
  );
}
