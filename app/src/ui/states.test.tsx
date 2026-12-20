import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ModuleNotReady, NoAccess, type NotReadyState, notReadyHint, notReadyLine } from "./states";

const STATES: NotReadyState[] = ["not_installed", "installing", "starting", "busy", "off", "down"];

/** The page's text, one string, without markup. */
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

const noop = () => undefined;

describe("ModuleNotReady", () => {
  it("says one verb for each state, with the module's name", () => {
    expect(STATES.map((state) => notReadyLine("Drive", state))).toEqual([
      "Drive is not installed yet",
      "Drive is being installed…",
      "Drive is starting…",
      "Drive is busy with an install or a removal…",
      "Drive is turned off",
      "Drive does not answer",
    ]);
    for (const state of STATES) expect(notReadyLine("Drive", state)).not.toMatch(/set up|—/);
  });

  it("tells members who to ask, and promises a retry only while the module works on it", () => {
    expect(notReadyHint("not_installed", false)).toBe("Ask an admin to install it.");
    expect(notReadyHint("off", false)).toBe("Ask an admin to turn it on.");
    expect(notReadyHint("not_installed", true)).toBeNull();
    expect(notReadyHint("off", true)).toBeNull();
    for (const state of ["installing", "starting", "busy", "down"] as const) {
      expect(notReadyHint(state, true)).toBe("This page tries again by itself.");
      expect(notReadyHint(state, false)).toBe("This page tries again by itself.");
    }
  });

  it("gives an admin the module's header, what it does, the state, one primary action and the details link", () => {
    const html = renderToStaticMarkup(
      <ModuleNotReady
        title="ERP"
        about="Purchase orders, bills, invoices, payments and the ledger."
        state="not_installed"
        admin
        action={{ label: "Install ERP", onClick: noop }}
        details={{ label: "Choose the company first", onClick: noop }}
        terminal={<code>omzero erp admin-install</code>}
      />,
    );
    expect(html).toContain('<h1 class="ui-page-header__title">ERP</h1>');
    expect(html).toContain("Purchase orders, bills, invoices, payments and the ledger.");
    expect(html).toContain('<h2 class="ui-empty__title">ERP is not installed yet</h2>');
    expect(html.match(/ui-btn--primary/g)).toHaveLength(1);
    expect(text(html)).toContain("Install ERP");
    expect(text(html)).toContain("Choose the company first");
    expect(html).toMatch(/<details class="ui-state__more"><summary>.*From a terminal<\/summary>/);
    expect(html).not.toContain("<details class=\"ui-state__more\" open");
    expect(text(html)).not.toContain("Ask an admin");
  });

  it("gives a member the same page with who to ask and no action, details or terminal steps", () => {
    const html = renderToStaticMarkup(
      <ModuleNotReady
        title="ERP"
        about="Purchase orders, bills, invoices, payments and the ledger."
        state="not_installed"
        admin={false}
        action={{ label: "Install ERP", onClick: noop }}
        details={{ label: "Choose the company first", onClick: noop }}
        terminal={<code>omzero erp admin-install</code>}
      />,
    );
    expect(html).toContain('<h1 class="ui-page-header__title">ERP</h1>');
    expect(html).toContain("ERP is not installed yet");
    expect(text(html)).toContain("Ask an admin to install it.");
    expect(html).not.toContain("<button");
    expect(html).not.toContain("Choose the company first");
    expect(html).not.toContain("omzero");
  });

  it("shows a note to everyone, and marks a waiting page as a live status", () => {
    const html = renderToStaticMarkup(<ModuleNotReady title="Sign" about="Signatures." state="installing" admin={false} note="Documents are kept." />);
    expect(html).toContain("Documents are kept.");
    expect(html).toContain('role="status"');
    expect(text(html)).toContain("This page tries again by itself.");
    const off = renderToStaticMarkup(<ModuleNotReady title="Sign" about="Signatures." state="off" admin={false} />);
    expect(off).not.toContain('role="status"');
  });

  it("keeps the module's page class", () => {
    const html = renderToStaticMarkup(<ModuleNotReady title="Drive" about="Files." state="off" admin className="drive-page" />);
    expect(html).toMatch(/^<section class="page ui-state-page drive-page">/);
  });
});

describe("NoAccess", () => {
  it("names the module and what to ask an admin for", () => {
    const html = renderToStaticMarkup(<NoAccess title="Proxmox" about="Hosts." permission="Proxmox access" className="pve-page" />);
    expect(html).toContain('<h1 class="ui-page-header__title">Proxmox</h1>');
    expect(html).toContain('<h2 class="ui-empty__title">You have no access to Proxmox yet</h2>');
    expect(text(html)).toContain("Ask an admin to give you Proxmox access in Access.");
    expect(html).not.toContain("<button");
  });

  it("says it one way on every page, and names the permission to ask for", () => {
    const pages: [string, string][] = [
      ["Access", "permission to see roles and people"],
      ["Expenses", "Expenses access"],
      ["Audit log", "permission to read the audit log"],
    ];
    for (const [title, permission] of pages) {
      const html = renderToStaticMarkup(<NoAccess bare title={title} permission={permission} />);
      expect(html).toContain(`<h2 class="ui-empty__title">You have no access to ${title} yet</h2>`);
      expect(text(html)).toContain(`Ask an admin to give you ${permission} in Access.`);
    }
  });
});

describe("no tagline under a state screen's title", () => {
  it("NoAccess shows no module line, and bare drops the page header for a tab inside a page", () => {
    const page = renderToStaticMarkup(<NoAccess title="Proxmox" about="Hosts." permission="Proxmox access" />);
    expect(page).not.toContain("Hosts.");
    expect(page).toContain('<h1 class="ui-page-header__title">Proxmox</h1>');
    const bare = renderToStaticMarkup(<NoAccess bare title="Modules" permission="the admin role" />);
    expect(bare).not.toContain("ui-page-header");
    expect(bare).toContain("You have no access to Modules yet");
  });

  it("ModuleNotReady says what the module does only while it is not installed, and never under the title", () => {
    const off = renderToStaticMarkup(<ModuleNotReady title="Sign" about="Signatures." state="off" admin={false} />);
    expect(off).not.toContain("Signatures.");
    const missing = renderToStaticMarkup(<ModuleNotReady title="Sign" about="Signatures." state="not_installed" admin={false} />);
    expect(missing).toContain('<p class="ui-empty__body">Signatures.</p>');
    expect(missing).not.toContain("ui-page-header__description");
  });
});
