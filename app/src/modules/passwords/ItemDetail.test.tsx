// @vitest-environment happy-dom
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";

import { button, click, render, unmount } from "../../ui/form/testing";
import { ItemDetail } from "./ItemDetail";
import { emptyItem, type Item } from "./vault";

afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

const login = (id: string, name: string, password: string): Item => ({ ...emptyItem("login"), id, name, password });

const A = login("a", "Router admin", "first-secret");
const B = login("b", "Mail", "second-secret");

const drawer = () => document.querySelector("dialog[open]") as HTMLElement | null;

/// The vault list around the panel: deleting closes the panel, and a row opens another item in the same panel.
function Vault({ deleted }: { deleted: string[] }) {
  const [open, setOpen] = useState<Item | null>(A);
  return (
    <>
      <button type="button" onClick={() => setOpen(B)}>
        Open Mail
      </button>
      <ItemDetail
        item={open}
        shared={undefined}
        collections={[]}
        onClose={() => setOpen(null)}
        onEdit={() => undefined}
        onDelete={(item) => {
          deleted.push(item.id ?? "");
          setOpen(null);
        }}
        onShare={() => Promise.resolve()}
      />
    </>
  );
}

describe("the vault item panel", () => {
  it("never shows the delete question or a revealed password on the next item", async () => {
    const deleted: string[] = [];
    const host = await render(<Vault deleted={deleted} />);
    await click(button(drawer() as HTMLElement, "Show"));
    expect(drawer()?.textContent).toContain("first-secret");
    await click(button(drawer() as HTMLElement, "Delete"));
    expect(drawer()?.textContent).toContain("Delete for good?");
    // A row opens the next item while the question is still showing.
    await click(button(host, "Open Mail"));
    expect(drawer()?.textContent).toContain("Mail");
    expect(drawer()?.textContent).not.toContain("Delete for good?");
    expect(drawer()?.textContent).not.toContain("second-secret");
    expect(deleted).toEqual([]);
  });

  it("asks again for the next item after a delete", async () => {
    const deleted: string[] = [];
    const host = await render(<Vault deleted={deleted} />);
    await click(button(drawer() as HTMLElement, "Delete"));
    await click(button(drawer() as HTMLElement, "Delete"));
    expect(deleted).toEqual(["a"]);
    await click(button(host, "Open Mail"));
    expect(drawer()?.textContent).not.toContain("Delete for good?");
    // One tap on Delete only asks.
    await click(button(drawer() as HTMLElement, "Delete"));
    expect(deleted).toEqual(["a"]);
    expect(drawer()?.textContent).toContain("Delete for good?");
  });
});
