// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";

import { ApiError } from "../../api/client";
import { allPages, isNotSetUp, MAX_PAGES } from "./api";
import { LABELS, ME, OTTO, RIA, STATUSES, dayFrom, sampleTasks, task } from "./fixtures";
import {
  activeFilters,
  adjacentStatus,
  assigneesOf,
  applyFilter,
  applyPatch,
  boardColumns,
  dueState,
  dueText,
  EMPTY_FILTER,
  gridMove,
  isDone,
  isFiltering,
  isTyping,
  lastProject,
  listMove,
  matchesQuery,
  myTaskGroups,
  nextLabelColor,
  orderStatuses,
  rememberProject,
  removeTask,
  savedView,
  saveView,
  suggestKey,
  timeAgo,
  toggledStatus,
  upsertTask,
  validKey,
  LABEL_COLORS,
} from "./state";

const TODAY = "2026-12-16";

describe("columns", () => {
  it("orders statuses by position and puts tasks in their column", () => {
    const shuffled = [STATUSES[3], STATUSES[0], STATUSES[2], STATUSES[1]].filter((status) => status !== undefined);
    expect(orderStatuses(shuffled).map((status) => status.id)).toEqual(["to-do", "in-progress", "in-review", "done"]);
    const columns = boardColumns(sampleTasks(TODAY), STATUSES);
    expect(columns.map((column) => [column.status.id, column.tasks.length])).toEqual([
      ["to-do", 5],
      ["in-progress", 2],
      ["in-review", 1],
      ["done", 1],
    ]);
  });

  it("keeps a task whose status is gone in the first column, ordered by position", () => {
    const lost = task({ title: "Lost", status: "archived-col", position: 0 });
    const columns = boardColumns([task({ title: "B", position: 5 }), lost], STATUSES);
    expect(columns[0]?.tasks.map((one) => one.title)).toEqual(["Lost", "B"]);
    expect(boardColumns([lost], [])).toEqual([]);
  });

  it("knows done from the final column, and toggles between first open and first final", () => {
    const open = task({ title: "Open", status: "in-review" });
    const done = task({ title: "Done", status: "done" });
    expect(isDone(open, STATUSES)).toBe(false);
    expect(isDone(done, STATUSES)).toBe(true);
    expect(isDone(task({ title: "?", status: "nope" }), STATUSES)).toBe(false);
    expect(toggledStatus(open, STATUSES)?.id).toBe("done");
    expect(toggledStatus(done, STATUSES)?.id).toBe("to-do");
    expect(toggledStatus(open, STATUSES.filter((status) => !status.is_final))).toBeNull();
  });

  it("finds the next column either way and stops at the edges", () => {
    expect(adjacentStatus(STATUSES, "to-do", 1)?.id).toBe("in-progress");
    expect(adjacentStatus(STATUSES, "in-progress", -1)?.id).toBe("to-do");
    expect(adjacentStatus(STATUSES, "to-do", -1)).toBeNull();
    expect(adjacentStatus(STATUSES, "done", 1)).toBeNull();
  });
});

describe("filters", () => {
  const tasks = sampleTasks(TODAY);

  it("searches ref, title and the readable text of the description", () => {
    const writing = tasks[2];
    if (!writing) throw new Error("fixture");
    expect(matchesQuery(writing, "checklist commissioning")).toBe(true);
    expect(matchesQuery(writing, writing.ref.toLowerCase())).toBe(true);
    expect(matchesQuery(writing, "ria")).toBe(true);
    expect(matchesQuery(writing, "person:p-ria")).toBe(false);
    expect(matchesQuery(writing, "   ")).toBe(true);
    expect(matchesQuery(writing, "crane")).toBe(false);
  });

  it("filters by assignee, priority and label, and counts what is on", () => {
    expect(applyFilter(tasks, { ...EMPTY_FILTER, assignee: "me" }, ME).every((one) => one.assignee_id === ME)).toBe(true);
    expect(applyFilter(tasks, { ...EMPTY_FILTER, assignee: "none" }, ME).map((one) => one.title)).toEqual(["Pick the spare parts shelf layout"]);
    expect(applyFilter(tasks, { ...EMPTY_FILTER, assignee: OTTO }, ME)).toHaveLength(1);
    expect(applyFilter(tasks, { ...EMPTY_FILTER, priorities: ["urgent", "high"] }, ME)).toHaveLength(3);
    expect(applyFilter(tasks, { ...EMPTY_FILTER, label: "l-bug" }, ME).map((one) => one.assignee_id)).toEqual([RIA]);
    expect(applyFilter(tasks, EMPTY_FILTER, ME)).toHaveLength(tasks.length);
    expect(activeFilters(EMPTY_FILTER)).toBe(0);
    expect(activeFilters({ ...EMPTY_FILTER, assignee: "me", priorities: ["low"], label: "x", q: "word" })).toBe(3);
    expect(isFiltering(EMPTY_FILTER)).toBe(false);
    expect(isFiltering({ ...EMPTY_FILTER, q: "a" })).toBe(true);
    expect(isFiltering({ ...EMPTY_FILTER, label: "l" })).toBe(true);
  });

  it("matches a task by any of its assignees", () => {
    const shared = task({ title: "Shared", assignee_ids: [RIA, ME] });
    const list = [shared, task({ title: "Otto's", assignee_id: OTTO }), task({ title: "Nobody's" })];
    expect(applyFilter(list, { ...EMPTY_FILTER, assignee: "me" }, ME).map((one) => one.title)).toEqual(["Shared"]);
    expect(applyFilter(list, { ...EMPTY_FILTER, assignee: RIA }, ME).map((one) => one.title)).toEqual(["Shared"]);
    expect(applyFilter(list, { ...EMPTY_FILTER, assignee: "none" }, ME).map((one) => one.title)).toEqual(["Nobody's"]);
    // A server before 0.3.0 sends `assignee_id` alone.
    const old = { ...task({ title: "Old", assignee_id: OTTO }), assignee_ids: undefined };
    expect(assigneesOf(old)).toEqual([OTTO]);
    expect(assigneesOf({ assignee_id: null })).toEqual([]);
    expect(applyFilter([old], { ...EMPTY_FILTER, assignee: OTTO }, ME)).toHaveLength(1);
  });
});

describe("due dates", () => {
  it("says how close a date is", () => {
    expect(dueState(null, TODAY)).toBeNull();
    expect(dueState("2026-12-15", TODAY)).toBe("overdue");
    expect(dueState(TODAY, TODAY)).toBe("today");
    expect(dueState("2026-12-23", TODAY)).toBe("soon");
    expect(dueState("2026-12-24", TODAY)).toBe("later");
    expect(dueState("2027-01-02", "2026-12-31")).toBe("soon");
  });

  it("names nearby days and dates the rest", () => {
    expect(dueText(TODAY, TODAY)).toBe("Today");
    expect(dueText("2026-12-17", TODAY)).toBe("Tomorrow");
    expect(dueText("2026-12-15", TODAY)).toBe("Yesterday");
    expect(dueText("2026-12-20", TODAY, "en-US")).toBe("Dec 20");
    expect(dueText("2027-02-01", TODAY, "en-US")).toBe("Feb 1, 2027");
  });

  it("groups my tasks by when they are due, most pressing first, done last and only when asked", () => {
    const tasks = sampleTasks(TODAY).filter((one) => one.assignee_id === ME);
    const done = (one: (typeof tasks)[number]) => isDone(one, STATUSES);
    const groups = myTaskGroups(tasks, TODAY, done);
    expect(groups.map((group) => [group.id, group.tasks.length])).toEqual([
      ["overdue", 1],
      ["today", 1],
      ["soon", 1],
      ["later", 1],
      ["none", 1],
    ]);
    expect(myTaskGroups(tasks, TODAY, done, true).at(-1)?.id).toBe("done");
    expect(myTaskGroups([], TODAY, done)).toEqual([]);
  });

  it("sorts inside a group by date, then urgency, then ref", () => {
    const a = task({ title: "a", number: 10, due_date: dayFrom(TODAY, 2), priority: "low" });
    const b = task({ title: "b", number: 2, due_date: dayFrom(TODAY, 2), priority: "urgent" });
    const c = task({ title: "c", number: 3, due_date: dayFrom(TODAY, 1), priority: "no-priority" });
    const d = task({ title: "d", number: 1, due_date: dayFrom(TODAY, 2), priority: "low" });
    const [soon] = myTaskGroups([a, b, c, d], TODAY, () => false);
    expect(soon?.tasks.map((one) => one.title)).toEqual(["c", "b", "d", "a"]);
  });

  it("says when a comment was written", () => {
    const now = new Date("2026-12-16T12:00:00");
    expect(timeAgo("2026-12-16T11:59:40", now)).toBe("just now");
    expect(timeAgo("2026-12-16T11:15:00", now)).toBe("45 min ago");
    expect(timeAgo("2026-12-16T07:00:00", now)).toBe("5 h ago");
    expect(timeAgo("2026-12-15T09:00:00", now)).toBe("yesterday");
    expect(timeAgo("2026-12-01T09:00:00", now, "en-US")).toBe("Dec 1");
    expect(timeAgo("2025-12-01T09:00:00", now, "en-US")).toBe("Dec 1, 2025");
    expect(timeAgo("not a date", now)).toBe("");
  });
});

describe("keyboard moves", () => {
  it("moves in a list and stops at the ends", () => {
    expect(listMove(3, 0, "ArrowDown")).toBe(1);
    expect(listMove(3, 2, "ArrowDown")).toBeNull();
    expect(listMove(3, 0, "ArrowUp")).toBeNull();
    expect(listMove(3, 1, "Home")).toBe(0);
    expect(listMove(3, 1, "End")).toBe(2);
    expect(listMove(3, 2, "End")).toBeNull();
    expect(listMove(3, 1, "a")).toBeNull();
  });

  it("moves on a board, skipping empty columns and keeping the row where it can", () => {
    const lengths = [3, 0, 1, 2];
    expect(gridMove(lengths, { col: 0, row: 2 }, "ArrowRight")).toEqual({ col: 2, row: 0 });
    expect(gridMove(lengths, { col: 2, row: 0 }, "ArrowRight")).toEqual({ col: 3, row: 0 });
    expect(gridMove(lengths, { col: 3, row: 1 }, "ArrowLeft")).toEqual({ col: 2, row: 0 });
    expect(gridMove(lengths, { col: 0, row: 1 }, "ArrowLeft")).toBeNull();
    expect(gridMove(lengths, { col: 3, row: 0 }, "ArrowRight")).toBeNull();
    expect(gridMove(lengths, { col: 0, row: 1 }, "ArrowDown")).toEqual({ col: 0, row: 2 });
    expect(gridMove(lengths, { col: 0, row: 2 }, "ArrowDown")).toBeNull();
    expect(gridMove(lengths, { col: 0, row: 0 }, "ArrowUp")).toBeNull();
    expect(gridMove(lengths, { col: 0, row: 2 }, "Home")).toEqual({ col: 0, row: 0 });
    expect(gridMove(lengths, { col: 0, row: 0 }, "End")).toEqual({ col: 0, row: 2 });
    expect(gridMove(lengths, { col: 0, row: 0 }, "Enter")).toBeNull();
  });

  it("does not take letters while someone types", () => {
    const input = document.createElement("input");
    const box = document.createElement("input");
    box.type = "checkbox";
    const area = document.createElement("textarea");
    const editable = document.createElement("div");
    editable.contentEditable = "true";
    const button = document.createElement("button");
    expect(isTyping(input)).toBe(true);
    expect(isTyping(area)).toBe(true);
    expect(isTyping(box)).toBe(false);
    expect(isTyping(button)).toBe(false);
    expect(isTyping(null)).toBe(false);
    document.body.append(editable);
    expect(isTyping(editable)).toBe(true);
    editable.remove();
  });
});

describe("changes", () => {
  it("shows a change before the server answers", () => {
    const one = task({ title: "Old", labels: [LABELS[0]].filter((label) => label !== undefined) });
    const changed = applyPatch(one, { title: "New", status: "done", assignee_id: null, due_date: TODAY, label_ids: ["l-site", "l-bug", "l-site", "gone"] }, LABELS);
    expect(changed).toMatchObject({ title: "New", status: "done", assignee_id: null, due_date: TODAY });
    expect(changed.labels.map((label) => label.id)).toEqual(["l-site", "l-bug"]);
    expect(applyPatch(one, {}, LABELS)).toEqual(one);
    expect(one.title).toBe("Old");
  });

  it("shows a change of assignees before the server answers", () => {
    const one = task({ title: "Shared", assignee_ids: [RIA, ME] });
    expect(applyPatch(one, { assignee_ids: [OTTO, RIA, OTTO] }, LABELS)).toMatchObject({ assignee_id: OTTO, assignee_ids: [OTTO, RIA] });
    expect(applyPatch(one, { assignee_ids: [] }, LABELS)).toMatchObject({ assignee_id: null, assignee_ids: [] });
    // `assignee_id` alone leaves that one person, as the server does.
    expect(applyPatch(one, { assignee_id: OTTO }, LABELS)).toMatchObject({ assignee_id: OTTO, assignee_ids: [OTTO] });
    expect(applyPatch(one, { assignee_id: null }, LABELS)).toMatchObject({ assignee_id: null, assignee_ids: [] });
  });

  it("puts a task in place or at the end, and takes one out", () => {
    const [a, b] = [task({ title: "a" }), task({ title: "b" })];
    expect(upsertTask([a, b], { ...a, title: "A" }).map((one) => one.title)).toEqual(["A", "b"]);
    const c = task({ title: "c" });
    expect(upsertTask([a, b], c)).toHaveLength(3);
    expect(removeTask([a, b], a.id)).toEqual([b]);
  });
});

describe("projects", () => {
  it("checks keys and suggests one from the name", () => {
    expect(validKey("OPS")).toBe(true);
    expect(validKey("A1")).toBe(true);
    expect(validKey("1A")).toBe(false);
    expect(validKey("A")).toBe(false);
    expect(validKey("ops")).toBe(false);
    expect(validKey("ABCDEFGHIJK")).toBe(false);
    expect(suggestKey("Site rollout")).toBe("SR");
    expect(suggestKey("Website")).toBe("WEBS");
    expect(suggestKey("Q1 planning review")).toBe("QPR");
    expect(suggestKey("Café")).toBe("CAFE");
    expect(suggestKey("2027")).toBe("");
    expect(suggestKey("")).toBe("");
    expect(validKey(suggestKey("a big long name with many many words in it ok"))).toBe(true);
  });

  it("gives new labels a color nobody uses yet", () => {
    expect(nextLabelColor([])).toBe(LABEL_COLORS[0]);
    expect(nextLabelColor(LABELS)).toBe("#9a7524");
    const full = LABEL_COLORS.map((color, index) => ({ id: `l${index}`, name: `l${index}`, color }));
    expect(LABEL_COLORS).toContain(nextLabelColor(full));
  });
});

describe("remembered choices", () => {
  beforeEach(() => localStorage.clear());

  it("remembers the last project and the view", () => {
    expect(lastProject()).toBeNull();
    rememberProject("pr-web");
    expect(lastProject()).toBe("pr-web");
    expect(savedView()).toBe("board");
    saveView("list");
    expect(savedView()).toBe("list");
  });
});

describe("api helpers", () => {
  it("follows cursors and stops at the page cap", async () => {
    const pages: Record<string, { items: number[]; next_cursor: string | null }> = {
      start: { items: [1, 2], next_cursor: "b" },
      b: { items: [3], next_cursor: null },
    };
    expect(await allPages((cursor) => Promise.resolve(pages[cursor ?? "start"] ?? { items: [], next_cursor: null }))).toEqual({
      items: [1, 2, 3],
      complete: true,
    });
    let calls = 0;
    const endless = await allPages((cursor) => {
      calls += 1;
      return Promise.resolve({ items: [cursor ?? "0"], next_cursor: String(calls) });
    });
    expect(calls).toBe(MAX_PAGES);
    expect(endless.complete).toBe(false);
  });

  it("knows the not set up answer", () => {
    expect(isNotSetUp(new ApiError(503, "tasks_not_set_up", "no engine"))).toBe(true);
    expect(isNotSetUp(new ApiError(503, "unavailable", "busy"))).toBe(false);
    expect(isNotSetUp(new ApiError(404, "tasks_not_set_up", "x"))).toBe(false);
    expect(isNotSetUp(new Error("x"))).toBe(false);
  });
});
