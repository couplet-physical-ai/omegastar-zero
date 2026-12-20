// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { click, render, unmount } from "../../ui/form/testing";
import { PeopleTabs, peopleView, peopleViewPath } from "./nav";

describe("the People views", () => {
  it("names the view of a path's first segment; profiles and Add person belong to the directory", () => {
    expect(peopleView("")).toBe("directory");
    expect(peopleView("teams")).toBe("teams");
    expect(peopleView("departments")).toBe("departments");
    expect(peopleView("org-chart")).toBe("org-chart");
    expect(peopleView("me")).toBe("me");
    expect(peopleView("new")).toBe("directory");
    expect(peopleView("0193b6f0-0000-7000-8000-0000000000a1")).toBe("directory");
  });

  it("keeps each view's address", () => {
    expect(["directory", "teams", "departments", "org-chart", "me"].map(peopleViewPath)).toEqual([
      "/people",
      "/people/teams",
      "/people/departments",
      "/people/org-chart",
      "/people/me/edit",
    ]);
  });
});

const tab = (host: HTMLElement, name: string) => [...host.querySelectorAll('[role="tab"]')].find((element) => element.textContent === name) ?? null;

describe("the People tab strip", () => {
  afterEach(async () => {
    await unmount();
    document.body.innerHTML = "";
  });

  it("is the kit's tab strip with the current view selected", async () => {
    const host = await render(<PeopleTabs current="teams" path="/people/teams" navigate={() => undefined} />);
    const list = host.querySelector('[role="tablist"]');
    expect(list?.getAttribute("aria-label")).toBe("People");
    expect([...host.querySelectorAll('[role="tablist"] [role="tab"]')].map((element) => element.textContent)).toEqual([
      "Directory",
      "Teams",
      "Departments",
      "Org chart",
      "Edit my profile",
    ]);
    expect(host.querySelector('[aria-selected="true"]')?.textContent).toBe("Teams");
    expect(host.querySelector("a")).toBeNull();
  });

  it("opens a view's address when it is picked, by click or arrow key", async () => {
    const navigate = vi.fn();
    const host = await render(<PeopleTabs current="" path="/people" navigate={navigate} />);
    await click(tab(host, "Org chart"));
    expect(navigate).toHaveBeenLastCalledWith("/people/org-chart");
    await act(async () => {
      host.querySelector('[role="tablist"]')?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
    expect(navigate).toHaveBeenLastCalledWith("/people/me/edit");
  });

  it("goes back to the directory from a profile, and stays put on the view already open", async () => {
    const navigate = vi.fn();
    const host = await render(<PeopleTabs current="0193b6f0-0000-7000-8000-0000000000a1" path="/people/0193b6f0-0000-7000-8000-0000000000a1" navigate={navigate} />);
    expect(host.querySelector('[aria-selected="true"]')?.textContent).toBe("Directory");
    await click(tab(host, "Directory"));
    expect(navigate).toHaveBeenCalledWith("/people");
    await unmount();

    const again = vi.fn();
    const open = await render(<PeopleTabs current="" path="/people/" navigate={again} />);
    await click(tab(open, "Directory"));
    expect(again).not.toHaveBeenCalled();
  });
});
