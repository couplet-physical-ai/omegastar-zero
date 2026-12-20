// @vitest-environment happy-dom
import axe from "axe-core";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { useTransport } from "../api/client";
import { type RawResponse, webTransport } from "../api/transport";
import { type CreateFormProps, type Creator, PermissionsProvider } from "./form/create";
import { MentionInput, MentionText, PeopleMenu, PeoplePicker, PersonSearch, menuKey } from "./people";
import type { MentionSource } from "./mentionSearch";
import { type PersonRef, type PrincipalRef, searchPrincipals } from "./peopleSearch";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ref = (id: string, name: string, email: string): PersonRef => ({ id, name, email, photo_url: `/api/v1/people/${id}/photo` });
const ADA = ref("p-ada", "Ada Lovelace", "ada@example.org");
const ADAM = ref("p-adam", "Adam Smith", "adam@example.org");
const GRACE = ref("p-grace", "Grace Hopper", "grace@example.org");
const everyone = [ADA, ADAM, GRACE];
const source = (query: string) => Promise.resolve(everyone.filter((person) => person.name.toLowerCase().includes(query.toLowerCase())));

let root: Root | null = null;

async function render(node: React.ReactNode): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(node));
  return host;
}

const wait = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

/** Types into a React-controlled field the way a browser does: set the value, then fire `input`. */
async function type(field: HTMLInputElement | HTMLTextAreaElement, value: string, caret = value.length) {
  const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(field, value);
    field.setSelectionRange(caret, caret);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await wait(200);
}

async function press(field: Element, key: string) {
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

const options = (host: HTMLElement) => [...host.querySelectorAll('[role="option"]')].map((option) => option.textContent);

beforeEach(() => {
  localStorage.clear();
  // Chips look people up by id; here the directory knows Ada only.
  useTransport({
    ...webTransport,
    request: (_method, path) =>
      path.startsWith("/api/v1/people/p-ada")
        ? Promise.resolve({ status: 200, contentType: "application/json", body: new TextEncoder().encode(JSON.stringify(ADA)) })
        : Promise.resolve({ status: 404, contentType: "application/json", body: new TextEncoder().encode("{}") }),
  });
});

afterEach(() => {
  useTransport(webTransport);
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

describe("menuKey", () => {
  it("wraps the arrows, picks with Enter and Tab, closes with Escape", () => {
    expect(menuKey("ArrowDown", 2, 3)).toEqual({ move: 0 });
    expect(menuKey("ArrowUp", 0, 3)).toEqual({ move: 2 });
    expect(menuKey("Enter", 1, 3)).toEqual({ pick: 1 });
    expect(menuKey("Tab", 5, 3)).toEqual({ pick: 2 });
    expect(menuKey("Escape", 0, 0)).toEqual({ close: true });
    expect(menuKey("Enter", 0, 0)).toBeNull();
    expect(menuKey("ArrowDown", 0, 0)).toBeNull();
    expect(menuKey("a", 0, 3)).toBeNull();
  });
});

const menuOf = (people: PersonRef[]) => (
  <PeopleMenu id="m" query="a" results={{ people, loading: false, failed: false, recent: false }} active={0} onActive={() => undefined} onPick={() => undefined} />
);

describe("PeopleMenu", () => {
  it("is a listbox with the active option selected", () => {
    const html = renderToStaticMarkup(
      <PeopleMenu id="m" query="ad" results={{ people: [ADA, ADAM], loading: false, failed: false, recent: false }} active={1} onActive={() => undefined} onPick={() => undefined} />,
    );
    expect(html).toContain('role="listbox"');
    expect(html).toContain('id="m-1" role="option" aria-selected="true"');
    expect(html).toContain("ada@example.org");
  });

  it("says when nobody matches", () => {
    const html = renderToStaticMarkup(
      <PeopleMenu id="m" query="zed" results={{ people: [], loading: false, failed: false, recent: false }} active={0} onActive={() => undefined} onPick={() => undefined} />,
    );
    expect(html).toContain("No one matches “zed”.");
  });

  it("shows no Recent heading while there is nobody recent", () => {
    const empty = renderToStaticMarkup(
      <PeopleMenu id="m" query="" results={{ people: [], loading: false, failed: false, recent: true }} active={0} onActive={() => undefined} onPick={() => undefined} />,
    );
    expect(empty).not.toContain("Recent");
    expect(empty).toContain("Type a name or email.");
    const some = renderToStaticMarkup(
      <PeopleMenu id="m" query="" results={{ people: [ADA], loading: false, failed: false, recent: true }} active={0} onActive={() => undefined} onPick={() => undefined} />,
    );
    expect(some).toContain("Recent");
  });

  it("brings itself into view as it opens and as its rows change", async () => {
    const asked: ScrollIntoViewOptions[] = [];
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (how?: boolean | ScrollIntoViewOptions) {
      if (typeof how === "object") asked.push(how);
    };
    try {
      await render(menuOf([ADA]));
      await act(async () => root?.render(menuOf([ADA, ADAM])));
      expect(asked).toEqual([{ block: "nearest" }, { block: "nearest" }]);
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });
});

function Picker({ start = [], multiple = true }: { start?: string[]; multiple?: boolean }) {
  const [value, setValue] = useState<string[]>(start);
  return (
    <>
      <PeoplePicker label="People" value={value} onChange={setValue} multiple={multiple} source={source} />
      <output>{value.join(",")}</output>
    </>
  );
}

describe("PeoplePicker", () => {
  it("adds people with the keyboard and leaves chosen ones out of the list", async () => {
    const host = await render(<Picker />);
    const input = host.querySelector("input") as HTMLInputElement;
    await type(input, "ad");
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(options(host)).toEqual(["Ada Lovelaceada@example.org", "Adam Smithadam@example.org"]);
    await press(input, "ArrowDown");
    expect(input.getAttribute("aria-activedescendant")).toMatch(/-1$/);
    await press(input, "Enter");
    expect(host.querySelector("output")?.textContent).toBe("p-adam");
    expect(input.value).toBe("");
    await type(input, "ad");
    expect(options(host)).toEqual(["Ada Lovelaceada@example.org"]);
    await press(input, "Tab");
    expect(host.querySelector("output")?.textContent).toBe("p-adam,p-ada");
  });

  it("removes the last chip with Backspace in an empty field, and one chip with its button", async () => {
    const host = await render(<Picker />);
    const input = host.querySelector("input") as HTMLInputElement;
    for (const query of ["ada", "grace"]) {
      await type(input, query);
      await press(input, "Enter");
    }
    expect(host.querySelector("output")?.textContent).toBe("p-ada,p-grace");
    await press(input, "Backspace");
    expect(host.querySelector("output")?.textContent).toBe("p-ada");
    await act(async () => (host.querySelector('[aria-label="Remove Ada Lovelace"]') as HTMLButtonElement).click());
    expect(host.querySelector("output")?.textContent).toBe("");
  });

  it("replaces the person when it holds one", async () => {
    const host = await render(<Picker multiple={false} start={["p-ada"]} />);
    await wait(0);
    expect(host.querySelector(".ui-person-chip")?.textContent).toContain("Ada Lovelace");
    const input = host.querySelector("input") as HTMLInputElement;
    await type(input, "grace");
    await press(input, "Enter");
    expect(host.querySelector("output")?.textContent).toBe("p-grace");
  });

  it("offers recent people before anything is typed, and closes on Escape", async () => {
    const host = await render(<Picker />);
    const input = host.querySelector("input") as HTMLInputElement;
    await type(input, "grace");
    await press(input, "Enter");
    await press(input, "Backspace");
    await press(input, "ArrowDown");
    expect(host.textContent).toContain("Recent");
    expect(options(host)).toEqual(["Grace Hoppergrace@example.org"]);
    await press(input, "Escape");
    expect(input.getAttribute("aria-expanded")).toBe("false");
  });
});

const P = (key: string, kind: PrincipalRef["kind"], label: string, detail?: string): PrincipalRef => ({ key, kind, label, detail: detail ?? null });
const PRINCIPALS: PrincipalRef[] = [
  P("team:t-1", "team", "Platform"),
  P("person:p-ada", "person", "Ada Lovelace", "ada@example.org"),
  P("role:admin", "role", "admin"),
  P("department:d-1", "department", "Engineering", "12 people"),
  P("everyone", "everyone", "Everyone", "40 people"),
  P("group:g-1", "group", "On call"),
  P("agent:a-1", "agent", "Release bot"),
];
const askedKinds: string[] = [];
const principalSource = (query: string, kinds: readonly PrincipalRef["kind"][]) => {
  askedKinds.push(kinds.join(","));
  return Promise.resolve(PRINCIPALS.filter((principal) => query === "*" || principal.label.toLowerCase().includes(query.toLowerCase())));
};

function Principals({ kinds, start = [] }: { kinds: PrincipalRef["kind"][]; start?: string[] }) {
  const [value, setValue] = useState<string[]>(start);
  return (
    <>
      <PeoplePicker label="Who" value={value} onChange={setValue} kinds={kinds} principalSource={principalSource} note={(principal) => (principal.key === "team:t-1" ? "Has access" : null)} />
      <output>{value.join(",")}</output>
    </>
  );
}

function NewTeam({ initialText, onCreated }: CreateFormProps<PrincipalRef>) {
  return (
    <dialog open aria-label="New team">
      <button type="button" onClick={() => onCreated(P("team:t-9", "team", initialText))}>
        Create team
      </button>
    </dialog>
  );
}

const ALL_KINDS: PrincipalRef["kind"][] = ["everyone", "person", "department", "team", "group", "role", "agent"];

describe("PeoplePicker with principal kinds", () => {
  it("groups the matches by kind, each group labelled, the options in the order the keys walk them", async () => {
    const host = await render(<Principals kinds={ALL_KINDS} />);
    const input = host.querySelector("input") as HTMLInputElement;
    await type(input, "*");
    expect(askedKinds.at(-1)).toBe(ALL_KINDS.join(","));
    const listbox = host.querySelector('[role="listbox"]') as HTMLElement;
    expect(input.getAttribute("aria-controls")).toBe(listbox.id);
    const groups = [...listbox.querySelectorAll('[role="group"]')].map((group) => document.getElementById(group.getAttribute("aria-labelledby") ?? "")?.textContent);
    expect(groups).toEqual(["Everyone", "People", "Departments", "Teams", "Groups", "Roles", "Agents"]);
    for (const child of listbox.children) expect(child.getAttribute("role")).toBe("group");
    for (const group of listbox.querySelectorAll('[role="group"]')) {
      for (const child of group.children) expect(child.getAttribute("role") === "option" || child.getAttribute("aria-hidden") === "true").toBe(true);
    }
    const ids = [...listbox.querySelectorAll('[role="option"]')].map((option) => option.id);
    expect(ids).toEqual(ids.map((_, index) => `${listbox.id}-${index}`));
    expect(options(host)[3]).toBe("PlatformHas access");
  });

  it("picks a team, a department and Everyone with the keyboard, keyed as the server keys them", async () => {
    const host = await render(<Principals kinds={ALL_KINDS} />);
    const input = host.querySelector("input") as HTMLInputElement;
    await type(input, "plat");
    expect(options(host)).toEqual(["PlatformHas access"]);
    await press(input, "Enter");
    await type(input, "eng");
    await press(input, "Enter");
    await type(input, "every");
    await press(input, "Enter");
    expect(host.querySelector("output")?.textContent).toBe("team:t-1,department:d-1,everyone");
    expect([...host.querySelectorAll(".ui-person-chip__name")].map((chip) => chip.textContent)).toEqual(["Platform", "Engineering", "Everyone"]);
    await type(input, "*");
    expect(options(host).some((text) => text?.startsWith("Platform"))).toBe(false);
    await press(input, "ArrowDown");
    expect(input.getAttribute("aria-activedescendant")).toMatch(/-1$/);
    await press(input, "Escape");
    expect(input.getAttribute("aria-expanded")).toBe("false");
  });

  it("ends with Add new … per creator for people who may create, and picks what was made", async () => {
    const teams: Creator<PrincipalRef> = { noun: "team", permission: "people:write", Form: NewTeam };
    const roles: Creator<PrincipalRef> = { noun: "role", permission: "access:admin", Form: NewTeam };
    function Creating() {
      const [value, setValue] = useState<string[]>([]);
      return (
        <PermissionsProvider can={(permission) => permission === "people:write"}>
          <PeoplePicker label="Who" value={value} onChange={setValue} kinds={ALL_KINDS} principalSource={principalSource} createPrincipals={[teams, roles]} />
          <output>{value.join(",")}</output>
        </PermissionsProvider>
      );
    }
    const host = await render(<Creating />);
    const input = host.querySelector("input") as HTMLInputElement;
    await type(input, "Ops crew");
    expect(options(host)).toEqual(["Add new team…"]);
    expect(input.getAttribute("aria-activedescendant")).toBe(host.querySelector('[role="option"]')?.id);
    await press(input, "Enter");
    const create = [...document.body.querySelectorAll("button")].find((button) => button.textContent === "Create team");
    await act(async () => create?.click());
    expect(host.querySelector("output")?.textContent).toBe("team:t-9");
    expect([...host.querySelectorAll(".ui-person-chip__name")].map((chip) => chip.textContent)).toEqual(["Ops crew"]);
  });

  it("offers only the kinds asked for", async () => {
    const host = await render(<Principals kinds={["team", "role"]} />);
    const input = host.querySelector("input") as HTMLInputElement;
    await type(input, "*");
    expect(options(host)).toEqual(["PlatformHas access", "admin"]);
  });

  it("the first Escape closes the list and clears the field before a dialog around it hears the key", async () => {
    let heard = 0;
    const host = await render(<Principals kinds={ALL_KINDS} />);
    host.addEventListener("keydown", (event) => event.key === "Escape" && (heard += 1));
    const input = host.querySelector("input") as HTMLInputElement;
    await type(input, "plat");
    await press(input, "Escape");
    expect(input.getAttribute("aria-expanded")).toBe("false");
    expect(input.value).toBe("");
    expect(heard).toBe(0);
    await press(input, "Escape");
    expect(heard).toBe(1);
  });

  it("the default source asks the principals route for the kinds it takes", async () => {
    const asked: string[] = [];
    useTransport({
      ...webTransport,
      request: (_method, path) => {
        asked.push(path);
        const items = [
          { principal: "everyone", kind: "everyone", id: null, label: "Everyone", sublabel: null, avatar_url: null, member_count: 40 },
          { principal: "team:t-1", kind: "team", id: "t-1", label: "Platform", sublabel: null, avatar_url: null, member_count: null },
          { principal: "person:p-ada", kind: "person", id: "p-ada", label: "Ada Lovelace", sublabel: "ada@example.org", avatar_url: null, member_count: null },
          { principal: "robot:1", kind: "robot", id: null, label: "Unknown", sublabel: null, avatar_url: null, member_count: null },
        ];
        return Promise.resolve({ status: 200, contentType: "application/json", body: new TextEncoder().encode(JSON.stringify({ items, next_cursor: null })) });
      },
    });
    expect(await searchPrincipals("pl", ["everyone", "team", "agent"])).toEqual([
      { key: "everyone", kind: "everyone", label: "Everyone", detail: "40 people", photo_url: null },
      { key: "team:t-1", kind: "team", label: "Platform", detail: null, photo_url: null },
    ]);
    expect(asked).toEqual(["/api/v1/docs/principals?q=pl&kinds=team&limit=25"]);
  });
});

describe("PersonSearch", () => {
  it("hands the pick over and clears itself", async () => {
    const picked: string[] = [];
    const host = await render(<PersonSearch label="Add a member" onPick={(person) => picked.push(person.id)} source={source} exclude={new Set(["p-ada"])} />);
    const input = host.querySelector("input") as HTMLInputElement;
    await type(input, "ad");
    expect(options(host)).toEqual(["Adam Smithadam@example.org"]);
    await press(input, "Enter");
    expect(picked).toEqual(["p-adam"]);
    expect(input.value).toBe("");
  });
});

function Mentions({ start = "", kindSource }: { start?: string; kindSource?: MentionSource | null }) {
  const [value, setValue] = useState(start);
  return (
    <>
      <MentionInput aria-label="Comment" value={value} onChange={setValue} source={source} kindSource={kindSource} />
      <output>{value}</output>
    </>
  );
}

describe("MentionInput", () => {
  it("offers people after @ and stores the pick as a mention", async () => {
    const host = await render(<Mentions />);
    const area = host.querySelector("textarea") as HTMLTextAreaElement;
    await type(area, "Thanks @gra");
    expect(area.getAttribute("aria-activedescendant")).toBe(host.querySelector("[role=option]")?.id);
    expect(options(host)).toEqual(["Grace Hoppergrace@example.org"]);
    await press(area, "Enter");
    expect(host.querySelector("output")?.textContent).toBe("Thanks @[Grace Hopper](person:p-grace) ");
    expect(area.value).toBe("Thanks @Grace Hopper ");
    expect(host.querySelector(".ui-mention-input__backdrop mark")?.textContent).toBe("@Grace Hopper");
  });

  it("passes axe with the list open: a textarea keeps its own role", async () => {
    const host = await render(<Mentions />);
    const area = host.querySelector("textarea") as HTMLTextAreaElement;
    await type(area, "Thanks @gra");
    expect(area.hasAttribute("role")).toBe(false);
    const result = await axe.run(host, { rules: { "color-contrast": { enabled: false }, region: { enabled: false } } });
    expect(result.violations.map((violation) => violation.id)).toEqual([]);
  });

  it("shows stored mentions as names and deletes a mention whole with Backspace", async () => {
    const host = await render(<Mentions start="cc @[Ada Lovelace](person:p-ada)" />);
    const area = host.querySelector("textarea") as HTMLTextAreaElement;
    expect(area.value).toBe("cc @Ada Lovelace");
    await act(async () => area.setSelectionRange(16, 16));
    await press(area, "Backspace");
    expect(host.querySelector("output")?.textContent).toBe("cc ");
  });

  it("turns a mention into text when it is edited, and leaves Enter alone when Escape closed the list", async () => {
    const host = await render(<Mentions start="@[Ada](person:p-ada) hi" />);
    const area = host.querySelector("textarea") as HTMLTextAreaElement;
    await type(area, "@Adx hi", 4);
    expect(host.querySelector("output")?.textContent).toBe("@Adx hi");
    await type(area, "@Adx hi @ad");
    await press(area, "Escape");
    expect(area.getAttribute("aria-activedescendant")).toBeNull();
    expect(host.querySelector("[role=listbox]")).toBeNull();
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => {
      area.dispatchEvent(enter);
    });
    expect(enter.defaultPrevented).toBe(false);
  });
});

const SEARCH = "/api/v1/mentions/search";
const reply = (status: number, body: unknown): RawResponse => ({ status, contentType: "application/json", body: new TextEncoder().encode(JSON.stringify(body)) });
const hit = (kind: string, id: string, label: string, detail = "") => ({ kind, id, label, detail, url: `/${kind}s/${id}`, markup: `@[${label}](${kind}:${id})` });
const NOTE = hit("note", "n-1", "Grace's notes", "Notebook");
const FILE = hit("file", "f-1", "Grace plan.pdf", "Shared");
const DOC = hit("doc", "d-1", "Grace page", "Engineering");
const TASK = hit("task", "t-1", "Grace task", "OPS-3");
const GRACE_HIT = hit("person", "p-grace", "Grace Hopper", "grace@example.org");

/** Answers `mentions.search` with `answer` and everything else as the suite's default transport does. */
function serveMentions(answer: () => Promise<RawResponse>, asked: string[] = []) {
  useTransport({
    ...webTransport,
    request: (_method, path) => {
      if (path.startsWith(SEARCH)) {
        asked.push(path);
        return answer();
      }
      return Promise.resolve(path.startsWith("/api/v1/people/p-ada") ? reply(200, ADA) : reply(404, {}));
    },
  });
}

/** The open @ menu's markup with the generated list id written as `LIST`. */
function menuMarkup(host: HTMLElement): string {
  const menu = host.querySelector(".ui-people-menu") as HTMLElement;
  const id = host.querySelector("[role=listbox]")?.id ?? "";
  return menu.outerHTML.replaceAll(id, "LIST");
}

/** What the @ menu shows for `typed`, and the markup after Enter picks the active row. */
async function mentionMenu(typed: string, kindSource?: MentionSource | null) {
  const host = await render(<Mentions kindSource={kindSource} />);
  const area = host.querySelector("textarea") as HTMLTextAreaElement;
  await type(area, typed);
  const shown = { options: options(host), heads: [...host.querySelectorAll(".ui-people-menu__head")].map((head) => head.textContent), markup: menuMarkup(host) };
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  return shown;
}

describe("MentionInput with the kinds modules add", () => {
  it("shows exactly the people menu when the answer has no module kinds, only people, pages or tasks, or fails", async () => {
    const people = await mentionMenu("Thanks @gra", null);
    expect(people.options).toEqual(["Grace Hoppergrace@example.org"]);
    expect(people.heads).toEqual(["People"]);
    const answers: Array<() => Promise<RawResponse>> = [
      () => Promise.resolve(reply(200, { items: [], next_cursor: null })),
      () => Promise.resolve(reply(200, { items: [GRACE_HIT, DOC, TASK], next_cursor: null })),
      () => Promise.resolve(reply(403, { error: { code: "forbidden", message: "no" } })),
      () => Promise.resolve(reply(500, {})),
      () => Promise.reject(new Error("offline")),
    ];
    for (const answer of answers) {
      serveMentions(answer);
      expect(await mentionMenu("Thanks @gra")).toEqual(people);
    }
  });

  it("adds a group per module kind below the people and stores the pick as that kind's mention", async () => {
    const asked: string[] = [];
    serveMentions(() => Promise.resolve(reply(200, { items: [GRACE_HIT, DOC, TASK, NOTE, FILE], next_cursor: null })), asked);
    const host = await render(<Mentions />);
    const area = host.querySelector("textarea") as HTMLTextAreaElement;
    await type(area, "Thanks @gra");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("q=gra");
    expect(asked[0]).not.toContain("kinds=");
    expect(options(host)).toEqual(["Grace Hoppergrace@example.org", "Grace's notesNotebook", "Grace plan.pdfShared"]);
    expect([...host.querySelectorAll(".ui-people-menu__head")].map((head) => head.textContent)).toEqual(["People", "note", "file"]);
    const group = host.querySelector("[role=group]") as HTMLElement;
    expect(group.getAttribute("aria-labelledby")).toBe(group.querySelector(".ui-people-menu__head")?.id);
    expect(host.querySelector("[role=option]")?.textContent).toBe("Grace Hoppergrace@example.org");
    await press(area, "ArrowDown");
    expect(area.getAttribute("aria-activedescendant")).toBe(host.querySelectorAll("[role=option]")[1]?.id);
    await press(area, "Enter");
    expect(host.querySelector("output")?.textContent).toBe("Thanks @[Grace's notes](note:n-1) ");
    expect(area.value).toBe("Thanks @Grace's notes ");
    expect(renderToStaticMarkup(<MentionText text="@[Grace's notes](note:n-1)" />)).toBe('<a class="ui-mention" href="/notes/n-1">@Grace&#x27;s notes</a>');
  });

  it("picks a module hit with the mouse", async () => {
    serveMentions(() => Promise.resolve(reply(200, { items: [FILE], next_cursor: null })));
    const host = await render(<Mentions start="see " />);
    const area = host.querySelector("textarea") as HTMLTextAreaElement;
    await type(area, "see @plan");
    expect(options(host)).toEqual(["Grace plan.pdfShared"]);
    expect(host.querySelector('[role="status"]')?.textContent).toBe("No one matches “plan”.");
    await act(async () => (host.querySelector("[role=option]") as HTMLElement).click());
    expect(host.querySelector("output")?.textContent).toBe("see @[Grace plan.pdf](file:f-1) ");
  });

  it("shows the people first and appends the module hits when they come", async () => {
    const pending: { answer?: (response: RawResponse) => void } = {};
    serveMentions(() => new Promise<RawResponse>((resolve) => (pending.answer = resolve)));
    const host = await render(<Mentions />);
    const area = host.querySelector("textarea") as HTMLTextAreaElement;
    await type(area, "Thanks @gra");
    expect(options(host)).toEqual(["Grace Hoppergrace@example.org"]);
    expect(host.querySelector("[role=group]")).toBeNull();
    await act(async () => pending.answer?.(reply(200, { items: [NOTE], next_cursor: null })));
    await wait(0);
    expect(options(host)).toEqual(["Grace Hoppergrace@example.org", "Grace's notesNotebook"]);
  });

  it("asks nothing while the query is empty, and once for a burst of keys", async () => {
    const asked: string[] = [];
    serveMentions(() => Promise.resolve(reply(200, { items: [], next_cursor: null })), asked);
    const host = await render(<Mentions />);
    const area = host.querySelector("textarea") as HTMLTextAreaElement;
    await type(area, "Thanks @");
    expect(asked).toEqual([]);
    for (const typed of ["Thanks @g", "Thanks @gr"]) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(area, typed);
        area.setSelectionRange(typed.length, typed.length);
        area.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    await type(area, "Thanks @gra");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("q=gra");
  });
});

describe("MentionText", () => {
  it("shows mentions as links to the person or page and the rest as text", () => {
    const html = renderToStaticMarkup(<MentionText text="Ask @[Ada](person:p-ada) about @[Plan [v2\]](doc:d-1) and @[X](thing:1)." />);
    expect(html).toBe('Ask <a class="ui-mention" href="/people/p-ada">@Ada</a> about <a class="ui-mention" href="/docs/pages/d-1">@Plan [v2]</a> and <span class="ui-mention">@X</span>.');
  });

  it("hands plain clicks to onOpen", async () => {
    const opened: string[] = [];
    const host = await render(<MentionText text="@[Ada](person:p-ada)" onOpen={(path) => opened.push(path)} />);
    const link = host.querySelector("a") as HTMLAnchorElement;
    const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    await act(async () => {
      link.dispatchEvent(click);
    });
    expect(opened).toEqual(["/people/p-ada"]);
    expect(click.defaultPrevented).toBe(true);
  });
});
