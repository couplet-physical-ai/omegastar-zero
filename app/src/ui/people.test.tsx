// @vitest-environment happy-dom
import axe from "axe-core";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { useTransport } from "../api/client";
import { webTransport } from "../api/transport";
import { MentionInput, MentionText, PeopleMenu, PeoplePicker, PersonSearch, menuKey } from "./people";
import type { PersonRef } from "./peopleSearch";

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

function Mentions({ start = "" }: { start?: string }) {
  const [value, setValue] = useState(start);
  return (
    <>
      <MentionInput aria-label="Comment" value={value} onChange={setValue} source={source} />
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
