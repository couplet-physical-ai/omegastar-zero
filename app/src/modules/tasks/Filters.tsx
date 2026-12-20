import { Button, type PersonRef, SearchField, Select } from "../../ui";
import { activeFilters, type Filter, isFiltering, PRIORITIES } from "./state";
import type { Label, Priority } from "./types";

export const SEARCH = "data-tasks-search";

/** Puts the caret in the screen's search field, as the `/` shortcut does. */
export function focusSearch(): boolean {
  const field = document.querySelector<HTMLInputElement>(`[${SEARCH}]`);
  if (!field) return false;
  field.focus();
  field.select();
  return true;
}

/** Search plus three plain dropdowns: who, how urgent, which label. */
export function Filters({
  filter,
  onChange,
  people,
  labels,
  shown,
  total,
  byAssignee = true,
}: {
  filter: Filter;
  onChange: (filter: Filter) => void;
  people: ReadonlyMap<string, PersonRef>;
  labels: readonly Label[];
  shown: number;
  total: number;
  /** Off on My tasks, where every task is the person's own. */
  byAssignee?: boolean;
}) {
  const assignees = [...people.values()].toSorted((a, b) => a.name.localeCompare(b.name));
  const count = activeFilters(filter);
  return (
    <div className="tasks-filters" role="search" aria-label="Filter tasks">
      <SearchField
        className="tasks-filters__search"
        value={filter.q}
        onChange={(q) => onChange({ ...filter, q })}
        placeholder="Search tasks"
        shortcut="/"
        {...{ [SEARCH]: "" }}
      />
      {byAssignee ? (
        <Select
          className="tasks-filters__select"
          aria-label="Filter by assignee"
          value={filter.assignee}
          options={[
            { value: "any", label: "Anyone" },
            { value: "me", label: "Assigned to me" },
            { value: "none", label: "Unassigned" },
            ...assignees.map((person) => ({ value: person.id, label: person.name })),
          ]}
          onChange={(assignee) => onChange({ ...filter, assignee })}
        />
      ) : null}
      <Select
        className="tasks-filters__select"
        aria-label="Priority"
        value={filter.priorities[0] ?? "any"}
        options={[{ value: "any", label: "Any priority" }, ...PRIORITIES.map((priority) => ({ value: priority.id, label: priority.label }))]}
        onChange={(value) => onChange({ ...filter, priorities: value === "any" ? [] : [value as Priority] })}
      />
      {labels.length ? (
        <Select
          className="tasks-filters__select"
          aria-label="Label"
          value={filter.label ?? "any"}
          options={[{ value: "any", label: "Any label" }, ...labels.map((label) => ({ value: label.id, label: label.name }))]}
          onChange={(value) => onChange({ ...filter, label: value === "any" ? null : value })}
        />
      ) : null}
      {count > 0 ? (
        <Button size="sm" variant="ghost" icon="close" onClick={() => onChange({ ...filter, assignee: "any", priorities: [], label: null })}>
          Clear filters
        </Button>
      ) : null}
      <span className="tasks-filters__count" role="status" aria-live="polite">
        {isFiltering(filter) ? `${shown} of ${total} tasks` : ""}
      </span>
    </div>
  );
}
