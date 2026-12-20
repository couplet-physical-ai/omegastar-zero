// @vitest-environment happy-dom
import axe from "axe-core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { activeTransport, useTransport } from "../../api/client";
import { webTransport } from "../../api/transport";
import { forgetGates } from "../../shell/gate";
import { RouterProvider } from "../../shell/router";
import { SessionProvider } from "../../shell/session";
import { ToastProvider } from "../../ui";
import { fieldError, storedDrafts, unmarkedFields } from "../../ui/form/testing";
import { isoDay } from "./state";
import { createTasksMock, type MockMode } from "./mockServer";
import TasksModule, { tasksRoute } from "./index";
import { readyTiming } from "./Screens";
import type { TaskEvent } from "./types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TODAY = isoDay(new Date());
const encoder = new TextEncoder();
const decoder = new TextDecoder();

let root: Root | null = null;
let mock = createTasksMock({ today: TODAY });
let opened: string[] = [];

async function mount(path: string, { mode = "on", admin = true }: { mode?: MockMode; admin?: boolean } = {}) {
  mock = createTasksMock({ today: TODAY, mode, admin });
  opened = [];
  useTransport({
    ...webTransport,
    request: (method, url, _headers, body) => {
      const answer = mock.handle(method, url, body ? JSON.parse(decoder.decode(body)) : undefined);
      return Promise.resolve({
        status: answer.status,
        contentType: "application/json",
        body: answer.status === 204 ? new Uint8Array() : encoder.encode(JSON.stringify(answer.body)),
      });
    },
    stream: (streamed, _headers, onText) => {
      opened.push(streamed);
      return mock.stream(onText);
    },
  });
  window.history.replaceState(null, "", path);
  const me = { id: "p-me", email: "sam@example.org", name: "Sam Rivera", roles: admin ? ["admin"] : ["member"], permissions: [], photo_url: null };
  const host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <RouterProvider>
        <ToastProvider>
          <SessionProvider me={me} onSignOut={() => Promise.resolve()}>
            <TasksModule />
          </SessionProvider>
        </ToastProvider>
      </RouterProvider>,
    ),
  );
  return host;
}

const wait = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

async function until<T>(find: () => T | null | undefined | false, what: string): Promise<T> {
  for (let tries = 0; tries < 60; tries += 1) {
    const found = find();
    if (found) return found;
    await wait(20);
  }
  throw new Error(`never found: ${what}`);
}

const byText = (text: string, selector = "*") =>
  [...document.querySelectorAll<HTMLElement>(selector)].find((element) => element.textContent?.trim() === text && element.children.length === 0) ?? null;

async function press(target: Element, key: string, init: KeyboardEventInit = {}) {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  });
  await wait(30);
}

async function focus(target: Element | null | undefined) {
  await act(async () => (target as HTMLElement).focus());
}

async function click(target: Element) {
  await act(async () => (target as HTMLElement).click());
  await wait(30);
}

async function type(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await wait(30);
}

async function choose(select: HTMLSelectElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await wait(50);
}

const button = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find((element) => element.textContent?.trim() === text) ?? null;

/** axe-core on the rendered page. Contrast needs real layout and is checked in the browser pass. */
async function expectAccessible(host: Element) {
  const result = await axe.run(host, { rules: { "color-contrast": { enabled: false }, region: { enabled: false } } });
  const found = result.violations.flatMap((violation) => violation.nodes.map((node) => `${violation.id}: ${node.target.join(" ")}`));
  expect(found).toEqual([]);
}

const posts = () => mock.log.filter((request) => request.method === "POST");

const focused = () => document.activeElement as HTMLElement | null;
/** The visible text of a control's label, its Required or Optional mark included. */
const labelText = (control: Element | null | undefined) => (control ? document.querySelector(`label[for="${CSS.escape(control.id)}"]`)?.textContent : null);
const panel = () => document.querySelector<HTMLDialogElement>("dialog.tasks-panel[open]");

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  forgetGates();
});

afterEach(() => {
  useTransport(webTransport);
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

describe("routes", () => {
  it("maps paths to screens", () => {
    expect(tasksRoute("/tasks")).toEqual({ screen: "mine" });
    expect(tasksRoute("/tasks/")).toEqual({ screen: "mine" });
    expect(tasksRoute("/tasks/projects")).toEqual({ screen: "projects" });
    expect(tasksRoute("/tasks/projects/pr%2Dops")).toEqual({ screen: "project", id: "pr-ops" });
    expect(tasksRoute("/tasks/OPS-3")).toEqual({ screen: "task", ref: "OPS-3" });
    expect(tasksRoute("/tasks/a/b/c")).toEqual({ screen: "unknown" });
  });
});

describe("not installed yet", () => {
  it("gives an admin Install Tasks when the module is absent, which opens module settings", async () => {
    const host = await mount("/tasks", { mode: "absent" });
    await until(() => byText("Tasks is not installed yet"), "title");
    expect(host.querySelector(".ui-page-header__title")?.textContent).toBe("Tasks");
    expect(host.textContent).toContain("find Tasks and switch it on");
    expect(host.textContent).not.toContain("Ask an admin");
    expect(button("Install Tasks")).not.toBeNull();
    await expectAccessible(host);
    await click(button("Install Tasks") as Element);
    expect(window.location.pathname).toBe("/settings/modules");
  });

  it("tells a member to ask an admin, with no action", async () => {
    const host = await mount("/tasks", { mode: "absent", admin: false });
    await until(() => byText("Tasks is not installed yet"), "title");
    expect(host.textContent).toContain("Ask an admin to install it.");
    expect(button("Install Tasks")).toBeNull();
  });

  it("gives an admin Turn Tasks on when it is off, and a member who to ask", async () => {
    await mount("/tasks", { mode: "off" });
    await until(() => byText("Tasks is turned off"), "title");
    await click(button("Turn Tasks on") as Element);
    await until(() => mock.log.some((request) => request.method === "PATCH" && request.path === "/api/modules/tasks"), "the module switch");
    act(() => root?.unmount());
    document.body.innerHTML = "";

    const host = await mount("/tasks", { mode: "off", admin: false });
    await until(() => byText("Tasks is turned off"), "member title");
    expect(host.textContent).toContain("Ask an admin to turn it on.");
    expect(button("Turn Tasks on")).toBeNull();
  });

  it("explains an engine that does not answer, with a retry, and asks again by itself", async () => {
    readyTiming.retryMs = 50;
    const host = await mount("/tasks", { mode: "engine" });
    await until(() => byText("Tasks is starting…"), "title");
    expect(host.textContent).toContain("This page tries again by itself.");
    expect(button("Try again")).not.toBeNull();
    await expectAccessible(host);
    const before = mock.log.length;
    await until(() => mock.log.length > before, "a second read");
    readyTiming.retryMs = 5000;
  });
});

/** Leaves Tasks, then opens it again with the workspaces read held until `open` (answered by `reply` if given). */
async function again(reply?: { status: number; body: unknown }) {
  act(() => root?.unmount());
  document.body.innerHTML = "";
  const inner = activeTransport();
  const asked: string[] = [];
  const gate: { open: () => void } = { open: () => undefined };
  const held = new Promise<void>((resolve) => {
    gate.open = resolve;
  });
  useTransport({
    ...inner,
    request: async (method, url, headers, body) => {
      const bare = url.split("?")[0] ?? url;
      asked.push(bare);
      if (bare === "/api/v1/tasks/workspaces") {
        await held;
        if (reply) return { status: reply.status, contentType: "application/json", body: encoder.encode(JSON.stringify(reply.body)) };
      }
      return inner.request(method, url, headers, body);
    },
  });
  const me = { id: "p-me", email: "sam@example.org", name: "Sam Rivera", roles: ["admin"], permissions: [], photo_url: null };
  const host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <RouterProvider>
        <ToastProvider>
          <SessionProvider me={me} onSignOut={() => Promise.resolve()}>
            <TasksModule />
          </SessionProvider>
        </ToastProvider>
      </RouterProvider>,
    ),
  );
  return { host, asked, open: () => act(async () => gate.open()) };
}

/** Watches the page from now on; `seen()` says whether a task card or row was ever on it. */
function watchTasks() {
  let seen = document.querySelector("[data-task-ref]") !== null;
  const observer = new MutationObserver(() => {
    if (document.querySelector("[data-task-ref]")) seen = true;
  });
  observer.observe(document.body, { childList: true, subtree: true });
  return {
    seen: () => {
      observer.disconnect();
      return seen;
    },
  };
}

describe("a second visit in the session", () => {
  it("paints the Tasks frame at once, asks for My tasks beside the workspaces, and shows only this visit's", async () => {
    await mount("/tasks");
    await until(() => document.querySelector("[data-task-ref]"), "the first visit's tasks");
    const second = await again();
    expect(document.querySelector(".shell__loading")).toBeNull();
    expect(document.querySelector('.tasks-skeleton[aria-label="Loading Tasks"]')).not.toBeNull();
    expect(document.querySelector(".ui-page-header__title")?.textContent).toBe("My tasks");
    expect(byText("My tasks")).not.toBeNull();
    expect(document.querySelector("[data-task-ref]")).toBeNull();
    expect(second.asked).toContain("/api/v1/tasks/workspaces");
    expect(second.asked).toContain("/api/v1/tasks/mine");
    await second.open();
    await until(() => document.querySelector("[data-task-ref]"), "this visit's tasks");
    expect(second.asked.filter((path) => path === "/api/v1/tasks/mine")).toHaveLength(1);
  });

  it("on a first visit, asks for My tasks beside the workspaces and shows them from that one request", async () => {
    await mount("/tasks");
    await until(() => document.querySelector("[data-task-ref]"), "the first visit's tasks");
    forgetGates();
    const first = await again();
    expect(first.asked).toContain("/api/v1/tasks/mine");
    expect(document.querySelector(".shell__loading")).not.toBeNull();
    await first.open();
    await until(() => document.querySelector("[data-task-ref]"), "the tasks");
    expect(first.asked.filter((path) => path === "/api/v1/tasks/mine")).toHaveLength(1);
  });

  it("switches to the starting page when the engine now does not answer", async () => {
    await mount("/tasks");
    await until(() => document.querySelector("[data-task-ref]"), "the first visit's tasks");
    const second = await again({ status: 503, body: { error: { code: "tasks_not_set_up", message: "The task engine is not reachable." } } });
    const tasks = watchTasks();
    await second.open();
    await until(() => byText("Tasks is starting…"), "the starting page");
    expect(tasks.seen()).toBe(false);
  });

  it("shows the off screen, and no tasks, when Tasks was turned off between visits", async () => {
    await mount("/tasks");
    await until(() => document.querySelector("[data-task-ref]"), "the first visit's tasks");
    act(() => root?.unmount());
    document.body.innerHTML = "";
    const tasks = watchTasks();
    await mount("/tasks", { mode: "off" });
    await until(() => byText("Tasks is turned off"), "the off screen");
    expect(tasks.seen()).toBe(false);
  });

  it("lands on no access after the grant is revoked, without showing the last visit's tasks", async () => {
    await mount("/tasks");
    await until(() => document.querySelector("[data-task-ref]"), "the first visit's tasks");
    const second = await again({ status: 403, body: { error: { code: "forbidden", message: "no" } } });
    const tasks = watchTasks();
    await second.open();
    await until(() => byText("You have no access to Tasks yet"), "no access");
    expect(tasks.seen()).toBe(false);
  });
});

describe("my tasks", () => {
  it("groups my tasks by due date and passes axe", async () => {
    const host = await mount("/tasks");
    await until(() => byText("Overdue"), "groups");
    const groups = [...host.querySelectorAll(".tasks-group__head span:first-child")].map((element) => element.textContent);
    expect(groups).toEqual(["Overdue", "Today", "Next 7 days", "Later", "No due date"]);
    // The shared page header comes first, with the open count beside the title and the Tasks tabs under it.
    const header = host.querySelector(".ui-page-header");
    expect(header?.querySelector("h1")?.textContent).toBe("My tasks");
    expect(header?.querySelector(".ui-page-header__description")?.textContent).toMatch(/^\d+ open$/);
    expect(header?.nextElementSibling?.querySelector('[role="tablist"]')?.getAttribute("aria-label")).toBe("Tasks");
    expect(host.textContent).not.toContain("Survey the access road");
    await expectAccessible(host);
  });

  it("shows done tasks on request and searches", async () => {
    const host = await mount("/tasks");
    await until(() => byText("Overdue"), "groups");
    await click(host.querySelector(".tasks-toolbar__done input") as Element);
    expect(host.textContent).toContain("Survey the access road");
    await type(host.querySelector("[data-tasks-search]") as HTMLInputElement, "crane");
    expect(host.querySelectorAll(".tasks-row")).toHaveLength(1);
    expect(host.textContent).toContain("1 of 6 tasks");
    await type(host.querySelector("[data-tasks-search]") as HTMLInputElement, "nothing matches this");
    expect(byText("No tasks match")).not.toBeNull();
  });

  it("moves with the arrow keys, opens with Enter and gives focus back on Esc", async () => {
    const host = await mount("/tasks");
    await until(() => byText("Overdue"), "groups");
    const rows = [...host.querySelectorAll<HTMLButtonElement>(".tasks-row__main")];
    expect(rows.filter((row) => row.tabIndex === 0)).toHaveLength(1);
    await focus(rows[0]);
    await press(rows[0] as Element, "ArrowDown");
    expect(focused()).toBe(rows[1]);
    await press(rows[1] as Element, "End");
    expect(focused()).toBe(rows.at(-1));
    await press(focused() as Element, "Home");
    expect(focused()).toBe(rows[0]);
    const ref = rows[0]?.dataset.taskRef ?? "";
    await click(rows[0] as Element);
    const dialog = await until(panel, "panel");
    expect(new URLSearchParams(window.location.search).get("task")).toBe(ref);
    await until(() => dialog.querySelector(".tasks-panel__title"), "panel title");
    await expectAccessible(dialog);
    await act(async () => dialog.dispatchEvent(new Event("cancel", { cancelable: true })));
    await wait(80);
    expect(panel()).toBeNull();
    expect(focused()?.dataset.taskRef).toBe(ref);
  });

  it("marks a task done with x", async () => {
    const host = await mount("/tasks");
    await until(() => byText("Overdue"), "groups");
    const row = host.querySelector<HTMLButtonElement>(".tasks-row__main") as HTMLButtonElement;
    await focus(row);
    await press(row, "x");
    await wait(50);
    const patch = mock.log.find((request) => request.method === "PATCH");
    expect(patch?.body).toEqual({ status: "done" });
    expect(host.textContent).not.toContain("Order the inverter spares");
  });

  it("lists a task I share, with the faces of everyone on it", async () => {
    const host = await mount("/tasks");
    await until(() => byText("OPS-1"), "my tasks");
    expect(host.querySelector('.tasks-row__main[data-task-ref="OPS-1"] .tasks-assignees')).toBeNull();
    mock.elsewhere.saveTask("OPS-4", { assignee_ids: ["p-ria", "p-me"] });
    await act(async () => mock.emit("task.updated", { kind: "task.updated", project_id: "pr-ops", task_id: "t-OPS-4", ref: "OPS-4", actor_id: "p-ria" }));
    const row = await until(() => host.querySelector('.tasks-row__main[data-task-ref="OPS-4"]'), "the shared task");
    expect(row.querySelectorAll(".tasks-assignees__face")).toHaveLength(2);
  });

  it("adds a task with n, assigned to me, and keeps the field ready", async () => {
    const host = await mount("/tasks");
    await until(() => byText("Overdue"), "groups");
    await press(document.body, "n");
    const field = host.querySelector<HTMLInputElement>("[data-tasks-quick-add]");
    expect(focused()).toBe(field);
    expect(field?.getAttribute("aria-required")).toBe("true");
    expect(unmarkedFields(host)).toEqual([]);
    await type(field as HTMLInputElement, "Call the transformer vendor");
    await act(async () => field?.form?.requestSubmit());
    await until(() => byText("Call the transformer vendor"), "new task");
    const create = mock.log.find((request) => request.method === "POST");
    expect(create?.body).toMatchObject({ title: "Call the transformer vendor", assignee_id: "p-me" });
    expect(field?.value).toBe("");
  });

  it("adds the typed title with the empty project's Add a task button", async () => {
    const host = await mount("/tasks/projects/pr-old");
    await until(() => byText("No tasks yet"), "empty project");
    const field = host.querySelector<HTMLInputElement>("[data-tasks-quick-add]") as HTMLInputElement;
    await type(field, "Order the racks");
    const add = [...host.querySelectorAll("button")].find((element) => element.textContent?.trim() === "Add a task") as Element;
    await click(add);
    await wait(50);
    expect(mock.log.find((request) => request.method === "POST")?.body).toMatchObject({ title: "Order the racks" });
  });

  it("ignores n while typing", async () => {
    const host = await mount("/tasks");
    await until(() => byText("Overdue"), "groups");
    const search = host.querySelector<HTMLInputElement>("[data-tasks-search]") as HTMLInputElement;
    await focus(search);
    await press(search, "n");
    expect(focused()).toBe(search);
  });

  it("opens a task from a mention link path", async () => {
    await mount("/tasks/OPS-3");
    const dialog = await until(panel, "panel");
    await until(() => dialog.querySelector<HTMLTextAreaElement>(".tasks-panel__title")?.value === "Write the commissioning checklist", "title");
    expect(window.location.pathname).toBe("/tasks");
  });
});

describe("projects", () => {
  it("lists projects and creates one with a suggested key", async () => {
    const host = await mount("/tasks/projects");
    await until(() => byText("Site rollout"), "projects");
    expect(host.textContent).toContain("Archived");
    await expectAccessible(host);
    await click(button("New project") as Element);
    const dialog = await until(() => document.querySelector("dialog[open]"), "dialog");
    const [name, key] = [...dialog.querySelectorAll<HTMLInputElement>("input")];
    await until(() => focused() === name, "focus on the name");
    expect(unmarkedFields(document.body)).toEqual([]);
    expect([labelText(name), labelText(key), labelText(dialog.querySelector("textarea"))]).toEqual(["NameRequired", "KeyRequired", "DescriptionOptional"]);
    expect(name?.getAttribute("aria-required")).toBe("true");
    expect(name?.required).toBe(true);
    await type(name as HTMLInputElement, "Battery yard");
    expect(key?.value).toBe("BY");
    await act(async () => dialog.querySelector<HTMLFormElement>("form")?.requestSubmit());
    await until(() => window.location.pathname.startsWith("/tasks/projects/pr-"), "navigated");
    expect(mock.log.find((request) => request.method === "POST")?.body).toMatchObject({ name: "Battery yard", key: "BY", workspace_id: "w-1" });
  });

  it("keeps the new project's fields when the save fails, shows the server's reason on its field, and checks the key first", async () => {
    await mount("/tasks/projects?new=1");
    const dialog = await until(() => document.querySelector("dialog[open]"), "dialog");
    const [name, key] = [...dialog.querySelectorAll<HTMLInputElement>("input")] as HTMLInputElement[];
    const description = dialog.querySelector<HTMLTextAreaElement>("textarea") as HTMLTextAreaElement;
    const form = () => dialog.querySelector<HTMLFormElement>("form");
    await type(name as HTMLInputElement, "Battery yard");
    await type(key as HTMLInputElement, "1by");
    await act(async () => form()?.requestSubmit());
    await wait(30);
    expect(fieldError(key as HTMLInputElement)).toBe("2 to 10 capital letters or digits, starting with a letter.");
    expect(posts()).toHaveLength(0);

    await type(key as HTMLInputElement, "BAT");
    await type(description, "Racks and cabling.");
    const real = mock.handle;
    mock.handle = (method, url, body) =>
      method === "POST" && url.startsWith("/api/v1/tasks/projects")
        ? { status: 400, body: { error: { code: "invalid_name", message: "name is not accepted", hint: "", fields: { name: "a project with this name was deleted today" } } } }
        : real(method, url, body);
    await act(async () => form()?.requestSubmit());
    await until(() => fieldError(name as HTMLInputElement), "the name error");
    expect(fieldError(name as HTMLInputElement)).toBe("A project with this name was deleted today.");
    expect([name?.value, key?.value, description.value]).toEqual(["Battery yard", "BAT", "Racks and cabling."]);
    expect(storedDrafts()).toContain("Battery yard");

    mock.handle = real;
    await act(async () => form()?.requestSubmit());
    await until(() => window.location.pathname.startsWith("/tasks/projects/pr-"), "navigated");
    expect(posts().at(-1)?.body).toMatchObject({ name: "Battery yard", key: "BAT", description: "Racks and cabling." });
    expect(storedDrafts()).toBe("");
  });

  it("shows the board, moves between cards with arrows and moves a card with Alt+Right", async () => {
    const host = await mount("/tasks/projects/pr-ops");
    await until(() => host.querySelector(".tasks-card"), "cards");
    const columns = [...host.querySelectorAll(".tasks-column__title")].map((element) => element.textContent);
    expect(columns).toEqual(["To do", "In progress", "In review", "Done"]);
    // Board and List sit in the page header's actions, both shown, with the way back to Projects in the title.
    const actions = host.querySelector(".ui-page-header__actions");
    expect([...(actions?.querySelectorAll('[role="tab"]') ?? [])].map((tab) => tab.textContent)).toEqual(["Board", "List"]);
    expect(host.querySelector(".ui-page-header h1 a")?.getAttribute("href")).toBe("/tasks/projects");
    // The board's filter has its own name, apart from the task panel's "Assignee" picker.
    expect(host.querySelectorAll('[aria-label="Filter by assignee"]')).toHaveLength(1);
    expect(host.querySelectorAll('[aria-label="Assignee"]')).toHaveLength(0);
    await expectAccessible(host);
    const first = host.querySelector<HTMLButtonElement>('.tasks-card[tabindex="0"]') as HTMLButtonElement;
    await focus(first);
    await press(first, "ArrowRight");
    expect(focused()?.closest(".tasks-column")?.querySelector(".tasks-column__title")?.textContent).toBe("In progress");
    await press(focused() as Element, "ArrowLeft");
    expect(focused()).toBe(first);
    const ref = first.dataset.taskRef;
    await press(first, "ArrowRight", { altKey: true });
    await wait(50);
    expect(mock.log.find((request) => request.method === "PATCH")?.body).toEqual({ status: "in-progress" });
    const moved = host.querySelector<HTMLElement>(`[data-task-ref="${ref}"]`);
    expect(moved?.closest(".tasks-column")?.querySelector(".tasks-column__title")?.textContent).toBe("In progress");
    expect(focused()).toBe(moved);
  });

  it("deletes a project once its key is typed, then lists the rest", async () => {
    await mount("/tasks/projects/pr-ops");
    await click(await until(() => button("Delete project"), "delete button"));
    const dialog = await until(() => document.querySelector<HTMLDialogElement>("dialog[open]"), "dialog");
    expect(dialog.getAttribute("role")).toBe("alertdialog");
    const submit = await until(() => [...dialog.querySelectorAll("button")].find((element) => element.textContent?.trim() === "Delete project"), "submit");
    expect(submit.disabled).toBe(true);
    await type(dialog.querySelector<HTMLInputElement>('input[name="confirm"]') as HTMLInputElement, "OPS");
    expect(submit.disabled).toBe(false);
    await act(async () => dialog.querySelector<HTMLFormElement>("form")?.requestSubmit());
    await until(() => window.location.pathname === "/tasks/projects", "back to projects");
    expect(mock.log.some((request) => request.method === "DELETE" && request.path === "/api/v1/tasks/projects/pr-ops")).toBe(true);
    expect(mock.projects().some((project) => project.id === "pr-ops")).toBe(false);
    expect(mock.tasks().some((task) => task.project_id === "pr-ops")).toBe(false);
    await until(() => byText("Website"), "the other projects");
    expect(byText("Site rollout")).toBeNull();
    expect(document.querySelector('[aria-label="Delete Website"]')).not.toBeNull();
  });

  it("shows no Delete project to a member", async () => {
    const host = await mount("/tasks/projects/pr-ops", { admin: false });
    await until(() => host.querySelector(".tasks-card"), "cards");
    expect(button("Delete project")).toBeNull();
    expect(host.querySelector('[aria-label^="Delete "]')).toBeNull();
  });

  it("switches to the list view and remembers it", async () => {
    const host = await mount("/tasks/projects/pr-ops");
    await until(() => host.querySelector(".tasks-card"), "cards");
    await click(button("List") as Element);
    expect(host.querySelector(".tasks-card")).toBeNull();
    expect(host.querySelectorAll(".tasks-row").length).toBe(7);
    expect(localStorage.getItem("omz.tasks.view")).toBe("list");
    await expectAccessible(host);
  });

  it("adds a task to a column from its plus button", async () => {
    const host = await mount("/tasks/projects/pr-ops");
    await until(() => host.querySelector(".tasks-card"), "cards");
    await click(host.querySelector('[aria-label="Add a task to In review"]') as Element);
    const field = host.querySelector<HTMLInputElement>("[data-tasks-quick-add]") as HTMLInputElement;
    expect(focused()).toBe(field);
    expect(field.placeholder).toBe("Add a task to In review");
    await type(field, "Check the relay settings");
    await act(async () => field.form?.requestSubmit());
    await until(() => byText("Check the relay settings"), "card");
    expect(mock.log.find((request) => request.method === "POST")?.body).toEqual({ title: "Check the relay settings", status: "in-review" });
  });

  it("keeps the typed title when adding fails and shows why under the field", async () => {
    const host = await mount("/tasks/projects/pr-ops");
    await until(() => host.querySelector(".tasks-card"), "cards");
    const field = host.querySelector<HTMLInputElement>("[data-tasks-quick-add]") as HTMLInputElement;
    await act(async () => field.form?.requestSubmit());
    await wait(30);
    expect(fieldError(field)).toBe("Title is required.");
    expect(posts()).toHaveLength(0);
    const real = mock.handle;
    mock.handle = (method, url, body) =>
      method === "POST" ? { status: 400, body: { error: { code: "invalid_title", message: "title is required", hint: "", fields: { title: "title cannot be only a mention" } } } } : real(method, url, body);
    await type(field, "Check the relay settings");
    await act(async () => field.form?.requestSubmit());
    await until(() => fieldError(field), "the title error");
    expect(fieldError(field)).toBe("Title cannot be only a mention.");
    expect(field.value).toBe("Check the relay settings");
    expect(storedDrafts()).toContain("Check the relay settings");
    mock.handle = real;
    await act(async () => field.form?.requestSubmit());
    await until(() => byText("Check the relay settings"), "card");
    expect(field.value).toBe("");
    expect(storedDrafts()).toBe("");
  });

  it("shows every assignee on cards and rows, and Assigned to me finds a task I share", async () => {
    const host = await mount("/tasks/projects/pr-ops?view=board");
    await until(() => byText("OPS-4"), "board");
    // Ria's task, shared with Otto, me and someone the directory does not know.
    mock.elsewhere.saveTask("OPS-4", { assignee_ids: ["p-ria", "p-otto", "p-me", "p-zed"] });
    await act(async () => mock.emit("task.updated", { kind: "task.updated", project_id: "pr-ops", task_id: "t-OPS-4", ref: "OPS-4", actor_id: "p-ria" }));
    const card = () => host.querySelector<HTMLElement>('.tasks-card[data-task-ref="OPS-4"]');
    await until(() => card()?.querySelectorAll(".tasks-assignees__face").length === 2, "two faces and a count");
    expect(card()?.querySelector(".tasks-assignees__more")?.textContent).toBe("+2");
    expect(card()?.querySelector(".tasks-assignees .ui-visually-hidden")?.textContent).toBe("Assigned to Ria Patel, Otto Lind, Sam Rivera and Someone");
    await choose(host.querySelector('select[aria-label="Filter by assignee"]') as HTMLSelectElement, "me");
    expect(card()).not.toBeNull();
    await choose(host.querySelector('select[aria-label="Filter by assignee"]') as HTMLSelectElement, "p-otto");
    expect([...host.querySelectorAll<HTMLElement>(".tasks-card")].map((one) => one.dataset.taskRef).toSorted()).toEqual(["OPS-4", "OPS-5"]);
    await click(button("List") as Element);
    const row = await until(() => host.querySelector('.tasks-row__main[data-task-ref="OPS-4"]'), "row");
    expect(row.querySelector(".tasks-assignees__more")?.textContent).toBe("+2");
    await expectAccessible(host);
  });

  it("filters the board by priority", async () => {
    const host = await mount("/tasks/projects/pr-ops");
    await until(() => host.querySelector(".tasks-card"), "cards");
    await choose(host.querySelector('select[aria-label="Priority"]') as HTMLSelectElement, "high");
    expect(host.querySelectorAll(".tasks-card")).toHaveLength(2);
    expect(host.textContent).toContain("2 of 7 tasks");
  });
});

describe("task panel", () => {
  it("shows No date in an empty date field instead of a date", async () => {
    await mount("/tasks?task=OPS-3");
    const dialog = await until(panel, "panel");
    await until(() => dialog.querySelectorAll('input[type="date"]').length === 2, "date fields");
    const [startInput, dueInput] = [...dialog.querySelectorAll<HTMLInputElement>('input[type="date"]')] as [HTMLInputElement, HTMLInputElement];
    expect(startInput.value).toBe("");
    expect(startInput.hasAttribute("data-empty")).toBe(true);
    expect(startInput.parentElement?.textContent).toBe("No date");
    expect(dueInput.value).not.toBe("");
    expect(dueInput.hasAttribute("data-empty")).toBe(false);
    expect(dueInput.parentElement?.textContent).not.toContain("No date");
    await click(dialog.querySelector('[aria-label="Clear due date"]') as Element);
    await until(() => dueInput.parentElement?.textContent === "No date", "due date empty");
  });

  it("edits status, priority and due date, and posts a comment", async () => {
    const host = await mount("/tasks?task=OPS-3");
    const dialog = await until(panel, "panel");
    await until(() => dialog.querySelector(".tasks-comment"), "comments");
    expect(dialog.textContent).toContain("Ria Patel");
    const status = await until(() => dialog.querySelector<HTMLSelectElement>(".tasks-props select"), "status select");
    await choose(status, "in-review");
    expect(mock.log.filter((request) => request.method === "PATCH").at(-1)?.body).toEqual({ status: "in-review" });
    const priority = [...dialog.querySelectorAll<HTMLSelectElement>(".tasks-props select")][1] as HTMLSelectElement;
    await choose(priority, "urgent");
    expect(mock.log.filter((request) => request.method === "PATCH").at(-1)?.body).toEqual({ priority: "urgent" });
    await click(dialog.querySelector('[aria-label="Clear due date"]') as Element);
    expect(mock.log.filter((request) => request.method === "PATCH").at(-1)?.body).toEqual({ due_date: null });
    const composer = dialog.querySelector<HTMLTextAreaElement>('textarea[aria-label="New comment"]') as HTMLTextAreaElement;
    expect(composer.getAttribute("aria-required")).toBe("true");
    expect(dialog.querySelector(".tasks-panel__title")?.getAttribute("aria-required")).toBe("true");
    expect(unmarkedFields(document.body)).toEqual([]);
    await type(composer, "Done with the first half.");
    await press(composer, "Enter", { ctrlKey: true });
    await until(() => dialog.querySelectorAll(".tasks-comment").length === 3, "new comment");
    expect(host.isConnected).toBe(true);
  });

  it("assigns several people, then takes one off", async () => {
    await mount("/tasks?task=OPS-3");
    const dialog = await until(panel, "panel");
    const input = await until(() => dialog.querySelector<HTMLInputElement>('input[aria-label="Assignees"]'), "assignees field");
    const patches = () => mock.log.filter((request) => request.method === "PATCH").map((request) => request.body);
    await type(input, "ria");
    await until(() => dialog.querySelector('[role="option"]')?.textContent?.includes("Ria Patel"), "Ria in the list");
    await press(input, "Enter");
    expect(patches().at(-1)).toEqual({ assignee_ids: ["p-me", "p-ria"] });
    await type(input, "otto");
    await until(() => dialog.querySelector('[role="option"]')?.textContent?.includes("Otto Lind"), "Otto in the list");
    await press(input, "Enter");
    expect(patches().at(-1)).toEqual({ assignee_ids: ["p-me", "p-ria", "p-otto"] });
    expect(mock.tasks().find((one) => one.ref === "OPS-3")?.assignee_id).toBe("p-me");
    await click(await until(() => dialog.querySelector('[aria-label="Remove Sam Rivera"]'), "Sam's chip"));
    expect(patches().at(-1)).toEqual({ assignee_ids: ["p-ria", "p-otto"] });
    // Off the task, "Assign to me" puts me back at the end.
    await click(await until(() => button("Assign to me"), "assign to me"));
    expect(patches().at(-1)).toEqual({ assignee_ids: ["p-ria", "p-otto", "p-me"] });
    expect(mock.tasks().find((one) => one.ref === "OPS-3")?.assignee_ids).toEqual(["p-ria", "p-otto", "p-me"]);
  });

  it("keeps one assignee for a server before 0.3.0", async () => {
    await mount("/tasks/projects/pr-ops?view=list");
    await until(() => byText("OPS-5"), "list");
    mock.elsewhere.asOldServer("OPS-5");
    await act(async () => window.history.pushState(null, "", "/tasks/projects/pr-ops?view=list&task=OPS-5"));
    await act(async () => window.dispatchEvent(new PopStateEvent("popstate")));
    const dialog = await until(panel, "panel");
    const input = await until(() => dialog.querySelector<HTMLInputElement>('input[aria-label="Assignee"]'), "assignee field");
    await type(input, "ria");
    await until(() => dialog.querySelector('[role="option"]')?.textContent?.includes("Ria Patel"), "Ria in the list");
    await press(input, "Enter");
    expect(mock.log.filter((request) => request.method === "PATCH").at(-1)?.body).toEqual({ assignee_id: "p-ria" });
  });

  it("toggles a label and edits the title", async () => {
    await mount("/tasks?task=OPS-3");
    const dialog = await until(panel, "panel");
    const chip = await until(() => [...dialog.querySelectorAll<HTMLButtonElement>(".tasks-label-picker .ui-chip")].find((chipButton) => chipButton.textContent?.includes("Bug")), "chip");
    expect(chip.getAttribute("aria-pressed")).toBe("false");
    await click(chip);
    expect(mock.log.filter((request) => request.method === "PATCH").at(-1)?.body).toEqual({ label_ids: ["l-docs", "l-bug"] });
    const title = dialog.querySelector<HTMLTextAreaElement>(".tasks-panel__title") as HTMLTextAreaElement;
    await type(title, "Write the full commissioning checklist");
    await act(async () => title.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
    await act(async () => title.blur());
    await wait(50);
    expect(mock.log.filter((request) => request.method === "PATCH").at(-1)?.body).toEqual({ title: "Write the full commissioning checklist" });
  });

  it("deletes a task after asking", async () => {
    await mount("/tasks?task=OPS-1");
    const dialog = await until(panel, "panel");
    await click(await until(() => dialog.querySelector('[aria-label="Delete OPS-1"]'), "delete"));
    await click(await until(() => button("Delete task"), "confirm"));
    await until(() => !panel(), "closed");
    expect(mock.tasks().some((task) => task.ref === "OPS-1")).toBe(false);
  });

  it("removes a link after asking", async () => {
    await mount("/tasks");
    mock.elsewhere.addLink("OPS-3", { id: "k-1", url: "https://example.org/checklist", title: "First site checklist" });
    await click(await until(() => byText("Write the commissioning checklist"), "task row"));
    const dialog = await until(panel, "panel");
    const anchor = await until(() => dialog.querySelector<HTMLAnchorElement>(".tasks-link a"), "link");
    expect(anchor.getAttribute("href")).toBe("https://example.org/checklist");
    await click(await until(() => dialog.querySelector('[aria-label="Remove link First site checklist"]'), "remove"));
    const confirm = await until(() => document.querySelector('dialog[role="alertdialog"][open]'), "confirm");
    expect(confirm.textContent).toContain("Remove this link?");
    await act(async () => confirm.querySelector<HTMLFormElement>("form")?.requestSubmit());
    await until(() => !dialog.querySelector(".tasks-link"), "link gone");
    expect(mock.log.filter((request) => request.method === "DELETE").at(-1)?.path).toBe("/api/v1/tasks/items/OPS-3/links/k-1");
    expect(mock.tasks().find((task) => task.ref === "OPS-3")?.links).toEqual([]);
  });

  it("renames, recolours and deletes a workspace label, saying how many tasks carry it", async () => {
    await mount("/tasks?task=OPS-3");
    const dialog = await until(panel, "panel");
    await click(await until(() => [...dialog.querySelectorAll<HTMLButtonElement>(".tasks-label-picker button")].find((one) => one.textContent === "Edit labels"), "edit labels"));
    const manager = await until(() => [...document.querySelectorAll("dialog[open]")].find((one) => one.textContent?.startsWith("Labels")), "labels dialog");
    expect(manager.textContent).toContain("on 1 task");
    await click(manager.querySelector('[aria-label="Edit label Docs"]') as Element);
    const editor = await until(() => [...document.querySelectorAll("dialog[open]")].find((one) => one.textContent?.includes("Edit label Docs")), "edit dialog");
    await type(editor.querySelector<HTMLInputElement>('input[name="name"]') as HTMLInputElement, "Manuals");
    await click(editor.querySelector('input[value="#6e5fae"]') as Element);
    await act(async () => editor.querySelector<HTMLFormElement>("form")?.requestSubmit());
    await wait(80);
    expect(mock.log.filter((request) => request.method === "PATCH").at(-1)).toEqual({ method: "PATCH", path: "/api/v1/tasks/workspaces/w-1/labels/l-docs", body: { name: "Manuals", color: "#6e5fae" } });
    const back = await until(() => [...document.querySelectorAll("dialog[open]")].find((one) => one.textContent?.startsWith("Labels")), "labels dialog again");
    await until(() => back.textContent?.includes("Manuals"), "renamed");
    await click(back.querySelector('[aria-label="Delete label Manuals"]') as Element);
    const confirm = await until(() => document.querySelector('dialog[role="alertdialog"][open]'), "confirm");
    expect(confirm.textContent).toContain("It is on 1 task.");
    await act(async () => confirm.querySelector<HTMLFormElement>("form")?.requestSubmit());
    await wait(80);
    expect(mock.log.filter((request) => request.method === "DELETE").at(-1)?.path).toBe("/api/v1/tasks/workspaces/w-1/labels/l-docs");
    expect(mock.labels().map((label) => label.id)).toEqual(["l-bug", "l-site"]);
    expect(mock.tasks().find((task) => task.ref === "OPS-3")?.labels).toEqual([]);
    await until(() => !document.querySelector('[aria-label="Delete label Manuals"]'), "label gone from the list");
  });

  it("hides label and link edits from people who may only read", async () => {
    await mount("/tasks", { admin: false });
    mock.elsewhere.addLink("OPS-3", { id: "k-1", url: "https://example.org/checklist", title: "First site checklist" });
    await click(await until(() => byText("Write the commissioning checklist"), "task row"));
    const dialog = await until(panel, "panel");
    await until(() => dialog.querySelector(".tasks-link a"), "link");
    expect(dialog.querySelector('[aria-label^="Remove link"]')).toBeNull();
    expect(button("Edit labels")).toBeNull();
  });

  it("says when a task is gone", async () => {
    await mount("/tasks?task=OPS-999");
    await until(() => byText("Task not found"), "not found");
  });
});

describe("empty", () => {
  it("offers to make the first project", async () => {
    const host = await mount("/tasks", { mode: "empty" });
    await until(() => byText("Start with a project"), "empty state");
    await expectAccessible(host);
  });
});

describe("server answers and live updates", () => {
  const OTHER = "p-ria";
  const event = (kind: string, ref: string | null, extra: Partial<TaskEvent> = {}): TaskEvent => ({
    kind,
    project_id: "pr-ops",
    task_id: ref ? `t-${ref}` : null,
    ref,
    actor_id: OTHER,
    ...extra,
  });

  it("asks for task pages of 100 and follows the cursor", async () => {
    await mount("/tasks/projects/pr-ops?view=list");
    await until(() => byText("OPS-1"), "list");
    const pages = mock.log.filter((request) => request.path.startsWith("/api/v1/tasks/projects/pr-ops/tasks"));
    expect(pages.length).toBeGreaterThan(0);
    expect(pages.every((request) => request.path.includes("limit=100"))).toBe(true);
    expect(opened).toEqual(["/api/v1/tasks/events"]);
  });

  it("shows another person's change to a task as it happens", async () => {
    await mount("/tasks/projects/pr-ops?view=board");
    await until(() => byText("OPS-1"), "board");
    mock.elsewhere.saveTask("OPS-1", { title: "Pour the second slab" });
    await act(async () => mock.emit("task.updated", event("task.updated", "OPS-1")));
    await until(() => byText("Pour the second slab"), "the new title");
    mock.elsewhere.saveTask("OPS-2", { title: "Order the inverters" });
    await act(async () => mock.emit("lagged", 4));
    await until(() => byText("Order the inverters"), "everything loaded again after lagging");
  });

  it("shows another person's rename in the open panel until you type a title of your own", async () => {
    await mount("/tasks?task=OPS-3");
    const dialog = await until(panel, "panel");
    const title = await until(() => dialog.querySelector<HTMLTextAreaElement>(".tasks-panel__title"), "title");
    await until(() => title.value === "Write the commissioning checklist", "the title");
    mock.elsewhere.saveTask("OPS-3", { title: "Write the startup checklist" });
    await act(async () => mock.emit("task.updated", event("task.updated", "OPS-3")));
    await until(() => title.value === "Write the startup checklist", "the other person's title");
    await type(title, "Write my own checklist");
    mock.elsewhere.saveTask("OPS-3", { title: "Write the shutdown checklist" });
    await act(async () => mock.emit("task.updated", event("task.updated", "OPS-3")));
    await wait(50);
    expect(title.value).toBe("Write my own checklist");
  });

  it("drops a task someone else deleted and closes its panel", async () => {
    await mount("/tasks?task=OPS-3");
    await until(panel, "panel");
    await act(async () => mock.emit("task.deleted", event("task.deleted", "OPS-3")));
    await until(() => !panel(), "panel closed");
  });

  it("loads the comments again when someone comments, with Delete only on your own", async () => {
    await mount("/tasks?task=OPS-3");
    const dialog = await until(panel, "panel");
    await until(() => dialog.querySelectorAll(".tasks-comment").length === 2, "comments");
    expect(dialog.querySelectorAll('[aria-label="Delete comment"]').length).toBe(1);
    mock.elsewhere.addComment("OPS-3", OTHER, "Checked, looks right.");
    await act(async () => mock.emit("comment.created", event("comment.created", "OPS-3")));
    await until(() => dialog.querySelectorAll(".tasks-comment").length === 3, "the new comment");
    expect(dialog.querySelectorAll('[aria-label="Delete comment"]').length).toBe(1);
    await act(async () => mock.emit("comment.created", event("comment.created", "OPS-1")));
    await wait(50);
    expect(dialog.querySelectorAll(".tasks-comment").length).toBe(3);
  });

  it("deletes your comment only after asking", async () => {
    await mount("/tasks?task=OPS-3");
    const dialog = await until(panel, "panel");
    await until(() => dialog.querySelectorAll(".tasks-comment").length === 2, "comments");
    await click(dialog.querySelector('[aria-label="Delete comment"]') as Element);
    const confirm = await until(() => document.querySelector('dialog[role="alertdialog"][open]'), "confirm");
    expect(confirm.textContent).toContain("Delete this comment?");
    expect(mock.log.some((request) => request.method === "DELETE")).toBe(false);
    await act(async () => confirm.querySelector<HTMLFormElement>("form")?.requestSubmit());
    await until(() => dialog.querySelectorAll(".tasks-comment").length === 1, "comment gone");
    expect(mock.log.filter((request) => request.method === "DELETE").at(-1)?.path).toMatch(/^\/api\/v1\/tasks\/comments\//);
  });

  it("sets and clears the start date", async () => {
    await mount("/tasks?task=OPS-3");
    const dialog = await until(panel, "panel");
    const field = await until(() => [...dialog.querySelectorAll<HTMLInputElement>('input[type="date"]')][0], "start date");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, "2026-12-20");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await wait(50);
    expect(mock.log.filter((request) => request.method === "PATCH").at(-1)?.body).toEqual({ start_date: "2026-12-20" });
    await click(await until(() => dialog.querySelector('[aria-label="Clear start date"]'), "clear start date"));
    expect(mock.log.filter((request) => request.method === "PATCH").at(-1)?.body).toEqual({ start_date: null });
  });

  it("picks the label someone else just made instead of failing on label_exists", async () => {
    await mount("/tasks?task=OPS-3");
    const dialog = await until(panel, "panel");
    mock.elsewhere.addLabel("Permits");
    await click(await until(() => [...dialog.querySelectorAll<HTMLButtonElement>(".tasks-label-picker button")].find((one) => one.textContent?.includes("Add new label")), "new label"));
    const creator = await until(() => [...document.querySelectorAll("dialog[open]")].find((one) => one.textContent?.includes("New label")), "label dialog");
    const input = creator.querySelector<HTMLInputElement>('input[name="name"]') as HTMLInputElement;
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(labelText(input)).toBe("NameRequired");
    await type(input, "Permits");
    await act(async () => input.form?.requestSubmit());
    await wait(80);
    const posted = mock.log.filter((request) => request.method === "POST" && request.path.endsWith("/labels"));
    expect(posted.length).toBe(1);
    const saved = mock.log.filter((request) => request.method === "PATCH").at(-1)?.body as { label_ids: string[] };
    expect(saved.label_ids).toHaveLength(2);
    expect(saved.label_ids.at(-1)).toMatch(/^l-/);
  });

  it("says on the Key field when another project has the key", async () => {
    await mount("/tasks/projects?new=1");
    const dialog = await until(() => document.querySelector("dialog[open]"), "dialog");
    const [name, key] = [...dialog.querySelectorAll<HTMLInputElement>("input")];
    await type(name as HTMLInputElement, "Ops again");
    await type(key as HTMLInputElement, "OPS");
    await act(async () => dialog.querySelector<HTMLFormElement>("form")?.requestSubmit());
    await until(() => dialog.textContent?.includes("Another project uses OPS. Pick another key."), "key taken");
    expect(fieldError(key as HTMLInputElement)).toBe("Another project uses OPS. Pick another key.");
    const sent = posts().length;
    await act(async () => dialog.querySelector<HTMLFormElement>("form")?.requestSubmit());
    await wait(30);
    expect(posts()).toHaveLength(sent);
    expect(fieldError(key as HTMLInputElement)).toBe("Another project uses OPS. Pick another key.");
    await type(key as HTMLInputElement, "OPS2");
    expect(dialog.textContent).not.toContain("Another project uses");
  });
});
