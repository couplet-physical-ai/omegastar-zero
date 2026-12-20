// @vitest-environment happy-dom
//
// The Drive section against the in-memory server (mock.ts). It covers browsing, folders, rename, move, trash, uploads
// over tus, sharing and links, shared drives, comments, versions, search, readiness states, the public page
// and the phone sheet.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useTransport } from "../../api/client";
import { forgetGates } from "../../shell/gate";
import { RouterProvider } from "../../shell/router";
import { SessionProvider } from "../../shell/session";
import { ToastProvider } from "../../ui";
import { editorFor, registerEditor } from "./editors";
import { engineName, extension, fileType, formatBytes, formatDate, formatWhen, nameProblem, nextFreeName } from "./format";
import DrivePage, { readyTiming } from "./index";
import { DriveMock, ME_ID } from "./mock";
import { parseRoute, paths } from "./routes";
import { UploadQueue } from "./upload";

vi.mock("../sign/pdf", () => ({
  openPdf: async () => ({
    pageCount: 1,
    page: async () => ({ width: 612, height: 792, render: async () => undefined }),
    destroy: () => undefined,
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mock: DriveMock;
let root: Root | null = null;

const ADMIN = { id: ME_ID, email: "robin@example.org", name: "Robin Park", roles: ["admin"], permissions: [] as string[], photo_url: null };
const MEMBER = { ...ADMIN, roles: ["member"], permissions: ["drive:read", "drive:write", "drive:share_public"] };

function phone(on: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: on && query.includes("max-width: 640px"),
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
}

beforeEach(() => {
  forgetGates();
  mock = new DriveMock({ now: () => Date.parse("2026-12-20T12:00:00Z") });
  useTransport(mock.transport());
  phone(false);
  readyTiming.retryMs = 50;
  sessionStorage.clear();
  localStorage.clear();
  if (typeof HTMLDialogElement !== "undefined") {
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    };
    HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
      this.removeAttribute("open");
    };
  }
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

async function render(path: string, me = ADMIN): Promise<HTMLElement> {
  window.history.replaceState(null, "", path);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <RouterProvider>
        <ToastProvider>
          <SessionProvider me={me} onSignOut={async () => undefined}>
            <DrivePage />
          </SessionProvider>
        </ToastProvider>
      </RouterProvider>,
    ),
  );
  return host;
}

const wait = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

async function until<T>(find: () => T | null | undefined | false, what: string, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const found = find();
    if (found) return found;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${document.body.innerHTML.slice(0, 3000)}`);
    await wait(20);
  }
}

const byText = (selector: string, text: string | RegExp, scope: ParentNode = document) =>
  [...scope.querySelectorAll<HTMLElement>(selector)].find((element) => (typeof text === "string" ? element.textContent?.trim() === text : text.test(element.textContent ?? ""))) ?? null;
const button = (text: string | RegExp, scope: ParentNode = document) => byText("button", text, scope);
const labelled = (label: string, scope: ParentNode = document) => scope.querySelector<HTMLElement>(`[aria-label="${CSS.escape(label)}"]`);
const openDialog = () => document.querySelector<HTMLDialogElement>("dialog[open]");
const rowOf = (name: string) => byText("tr", new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));

async function click(element: Element | null) {
  if (!element) throw new Error("nothing to click");
  await act(async () => (element as HTMLElement).click());
  await wait(10);
}

async function typeInto(field: Element | null, value: string) {
  if (!field) throw new Error("no field");
  const element = field as HTMLInputElement | HTMLTextAreaElement;
  await act(async () => {
    const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await wait(10);
}

async function choose(select: Element | null, value: string) {
  if (!select) throw new Error("no select");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await wait(10);
}

async function submitDialog() {
  const form = openDialog()?.querySelector("form");
  if (!form) throw new Error("no form in the dialog");
  await act(async () => form.requestSubmit());
  await wait(30);
}

/** Opens the row's actions and picks `entry`. */
async function rowAction(name: string, entry: string) {
  const row = await until(() => rowOf(name), `row ${name}`);
  await click(labelled(`Actions for ${name}`, row));
  await click(await until(() => byText("[role=menuitem]", entry), `menu entry ${entry}`));
}

const stored = (name: string) => [...mock.items.values()].find((item) => item.name === name);

describe("routes", () => {
  it("reads and writes every Drive path, with engine ids percent-encoded", () => {
    expect(parseRoute("/drive")).toEqual({ view: "folder", driveId: "personal", folderId: null });
    expect(parseRoute(paths.folder("ds$1!x", "it$2!x"))).toEqual({ view: "folder", driveId: "ds$1!x", folderId: "it$2!x" });
    expect(paths.folder("ds$1!x", "it$2!x")).toBe("/drive/drives/ds%241!x/it%242!x");
    expect(parseRoute(paths.item("it:9="))).toEqual({ view: "item", id: "it:9=" });
    expect(parseRoute("/drive/trash")).toEqual({ view: "trash", driveId: "personal" });
    expect(parseRoute(paths.trash("ds$1"))).toEqual({ view: "trash", driveId: "ds$1" });
    expect(parseRoute("/drive/s/abc")).toEqual({ view: "public", token: "abc" });
    expect(parseRoute("/drive/items/a/b")).toEqual({ view: "unknown" });
    expect(paths.folder("personal")).toBe("/drive");
    expect(paths.search("a b")).toBe("/drive/search?q=a%20b");
  });
});

describe("format", () => {
  it("names an engine image in plain words", () => {
    expect(engineName("docker.io/opencloudeu/opencloud:9.1.2")).toBe("OpenCloud 9.1.2");
    expect(engineName("docker.io/apache/tika:4.2.0")).toBe("Apache Tika 4.2.0");
    expect(engineName("docker.io/twentycrm/twenty:v2.74.0")).toBe("Twenty 2.74.0");
    expect(engineName("registry.example.com/team/engine@sha256:abc")).toBe("Engine");
    expect(engineName("constructor:1")).toBe("Constructor 1");
  });

  it("writes dates and times like every other module", () => {
    expect(formatDate("2026-12-01T12:00:00", "2026-12-20")).toBe("Dec 1");
    expect(formatDate("2025-12-01T12:00:00", "2026-12-20")).toBe("Dec 1, 2025");
    expect(formatDate("2099-01-31", "2026-12-20")).toBe("Jan 31, 2099");
    const now = new Date(2026, 11, 20, 12, 0).getTime();
    expect(formatWhen(new Date(now - 5 * 60_000).toISOString(), now)).toBe("5 min ago");
    expect(formatWhen(new Date(now - 3 * 3_600_000).toISOString(), now)).toBe("3 h ago");
    expect(formatWhen(new Date(2026, 11, 19, 9, 0).toISOString(), now)).toBe("yesterday");
  });

  it("sizes, names and kinds", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(48_213)).toBe("47.1 KB");
    expect(formatBytes(3 * 1024 ** 3)).toBe("3 GB");
    expect(nameProblem("ok.txt")).toBeNull();
    expect(nameProblem("a/b")).toMatch(/slashes/);
    expect(nameProblem(" lead")).toMatch(/spaces/);
    expect(nameProblem("..")).not.toBeNull();
    expect(nextFreeName("plan.pdf", (name) => name === "plan (2).pdf")).toBe("plan (3).pdf");
    expect(nextFreeName("Folder", () => false)).toBe("Folder (2)");
    expect(extension("archive.tar.gz")).toBe("gz");
    expect(fileType({ kind: "file", name: "x.docx", mime_type: null })).toBe("document");
    expect(fileType({ kind: "file", name: "x", mime_type: "image/png" })).toBe("image");
    expect(fileType({ kind: "folder", name: "x.pdf", mime_type: null })).toBe("folder");
  });
});

describe("editors", () => {
  it("finds a registered editor by MIME type, then by extension, until it is removed", () => {
    const component = (() => null) as never;
    expect(editorFor({ kind: "file", name: "a.odt", mime_type: null })).toBeNull();
    const remove = registerEditor({ id: "test-odt", name: "Test", types: [".odt", "application/vnd.oasis.opendocument.text"], edits: true, component });
    expect(editorFor({ kind: "file", name: "a.odt", mime_type: null })?.id).toBe("test-odt");
    expect(editorFor({ kind: "file", name: "a.bin", mime_type: "application/vnd.oasis.opendocument.text" })?.id).toBe("test-odt");
    expect(editorFor({ kind: "folder", name: "a.odt", mime_type: null })).toBeNull();
    remove();
    expect(editorFor({ kind: "file", name: "a.odt", mime_type: null })).toBeNull();
  });
});

describe("My drive", () => {
  it("lists folders first with the hand-over folder on top, and says how much space is used", async () => {
    await render("/drive");
    await until(() => rowOf("Budget 2027.xlsx"), "the list");
    const names = [...document.querySelectorAll(".drive-namecell__link")].map((link) => link.textContent);
    expect(names.slice(0, 4)).toEqual(["Jordan Lee", "Photos", "Projects", "Receipts"]);
    expect(rowOf("Jordan Lee")?.textContent).toContain("From Jordan Lee, who left");
    expect(document.querySelector(".drive-quota")?.textContent).toMatch(/of 10 GB used/);
    expect(document.querySelector(".drive-nav [aria-selected=true]")?.textContent).toBe("My drive");
  });

  it("asks for the folder, the drives and the hand-overs while the readiness probe is still out", async () => {
    const inner = mock.transport();
    const asked: string[] = [];
    const gate: { open?: () => void } = {};
    const held = new Promise<void>((resolve) => {
      gate.open = resolve;
    });
    useTransport({
      ...inner,
      request: async (method, path, headers, body) => {
        asked.push(path.split("?")[0] ?? path);
        if (path.startsWith("/api/v1/drive/quota")) await held;
        return inner.request(method, path, headers, body);
      },
    });
    await render("/drive");
    await until(() => asked.includes("/api/v1/drive/items"), "the listing request");
    expect(asked).toEqual(expect.arrayContaining(["/api/v1/drive/quota", "/api/v1/drive/drives", "/api/v1/drive/handovers"]));
    await act(async () => gate.open?.());
    await until(() => rowOf("Budget 2027.xlsx"), "the list");
    // The listing the page started is the one it shows: nothing is asked twice.
    expect(asked.filter((path) => path === "/api/v1/drive/items")).toHaveLength(1);
    expect(asked.filter((path) => path === "/api/v1/drive/drives")).toHaveLength(1);
  });

  it("asks for a folder the page started early once more only when Drive was not ready, never after a refusal", async () => {
    const inner = mock.transport();
    let items = 0;
    useTransport({
      ...inner,
      request: async (method, path, headers, body) => {
        if (path.startsWith("/api/v1/drive/items")) {
          items += 1;
          const refusal = { code: "drive_item_not_found", message: "no such folder" };
          return { status: 404, contentType: "application/json", body: new TextEncoder().encode(JSON.stringify({ error: refusal })) };
        }
        return inner.request(method, path, headers, body);
      },
    });
    await render("/drive/drives/personal/missing-folder");
    await until(() => document.body.textContent?.includes("This folder is not there"), "the refusal");
    expect(items).toBe(1);
  });

  it("says what to do at an address that leads nowhere", async () => {
    await render("/drive/elsewhere");
    await until(() => byText(".ui-empty__title", "Nothing here"), "the empty state");
    expect(document.querySelector(".ui-empty__body")?.textContent).toContain("Open My drive");
    expect(byText("a", "Go to My drive")).not.toBeNull();
  });

  it("makes a folder, and shows the server's reason on the field when the name is taken", async () => {
    await render("/drive");
    await click(await until(() => button("New"), "New"));
    await click(await until(() => byText("[role=menuitem]", "New folder"), "New folder"));
    await typeInto(openDialog()?.querySelector("input[name=name]") ?? null, "Photos");
    await submitDialog();
    await until(() => openDialog()?.textContent?.includes("already something called Photos"), "the conflict on the field");
    await typeInto(openDialog()?.querySelector("input[name=name]") ?? null, "Plans");
    await submitDialog();
    await until(() => rowOf("Plans"), "the new folder");
    expect(stored("Plans")?.kind).toBe("folder");
  });

  it("renames from the row's menu", async () => {
    await render("/drive");
    await rowAction("Meeting notes.md", "Rename…");
    const field = openDialog()?.querySelector<HTMLInputElement>("input[name=name]");
    expect(field?.value).toBe("Meeting notes.md");
    await typeInto(field ?? null, "Weekly notes.md");
    await submitDialog();
    await until(() => rowOf("Weekly notes.md"), "the new name");
    expect(stored("Meeting notes.md")).toBeUndefined();
  });

  it("moves a file into a folder it picks", async () => {
    await render("/drive");
    await rowAction("Proposal draft.docx", "Move…");
    await click(await until(() => byText(".drive-picker__row", "Projects"), "the Projects folder"));
    await until(() => byText("[aria-current=location]", "Projects"), "inside Projects");
    await click(button("Move here", openDialog() ?? document));
    await until(() => !rowOf("Proposal draft.docx"), "the file gone from here");
    expect(stored("Proposal draft.docx")?.parent_id).toBe(stored("Projects")?.id);
  });

  it("copies into another drive", async () => {
    await render("/drive");
    await rowAction("Floor plan.pdf", "Copy to…");
    const dialog = await until(() => openDialog(), "the dialog");
    const design = [...mock.drives.values()].find((drive) => drive.name === "Design");
    await choose(dialog.querySelector("select"), design?.id ?? "");
    await until(() => byText("[aria-current=location]", "Design"), "the Design drive");
    await click(button("Copy here", dialog));
    await until(() => !openDialog(), "the dialog closed");
    expect([...mock.items.values()].filter((item) => item.name === "Floor plan.pdf").map((item) => item.drive_id)).toContain(design?.id);
  });

  it("moves to the trash, restores, deletes for good and empties the trash", async () => {
    await render("/drive");
    await rowAction("Team offsite.jpg", "Move to trash");
    await click(button("Move to trash", openDialog() ?? document));
    await until(() => !rowOf("Team offsite.jpg"), "the file gone");
    await click(byText("a", "Trash"));
    await until(() => rowOf("Team offsite.jpg"), "the file in the trash");
    await click(button("Restore", rowOf("Team offsite.jpg") ?? document));
    await until(() => !rowOf("Team offsite.jpg"), "restored");
    expect(stored("Team offsite.jpg")).toBeDefined();
    await rowAction("Old logo.png", "Delete for good…");
    await click(button("Delete for good", openDialog() ?? document));
    await until(() => !rowOf("Old logo.png"), "deleted for good");
    await click(button("Empty trash"));
    await click(button("Empty trash", openDialog() ?? document));
    await until(() => document.body.textContent?.includes("The trash is empty"), "an empty trash");
  });

  it("restores under a new name when the place is taken", async () => {
    mock.addFile(mock.rootOf(mock.personal), "Draft v1.docx", null, "new");
    await render("/drive/trash");
    await click(button("Restore", await until(() => rowOf("Draft v1.docx"), "the trashed draft")));
    const field = await until(() => openDialog()?.querySelector<HTMLInputElement>("input[name=name]"), "the rename");
    expect(field.value).toBe("Draft v1 (2).docx");
    await submitDialog();
    await until(() => !openDialog(), "restored");
    expect(stored("Draft v1 (2).docx")).toBeDefined();
  });

  it("keeps My drive lit inside a hand-over folder, however it was opened", async () => {
    await render("/drive");
    await click(await until(() => byText(".drive-namecell__link", "Jordan Lee"), "the hand-over folder"));
    await until(() => rowOf("Handbook.pdf"), "its files");
    expect(document.querySelector(".drive-nav [aria-selected=true]")?.textContent).toBe("My drive");
    act(() => root?.unmount());
    root = null;
    document.body.innerHTML = "";
    await render(paths.shared());
    await click(await until(() => byText(".drive-namecell__link", "Jordan Lee"), "the hand-over folder under shared with me"));
    await until(() => rowOf("Handbook.pdf"), "its files");
    expect(document.querySelector(".drive-nav [aria-selected=true]")?.textContent).toBe("My drive");
  });

  it("deletes a hand-over folder for good, with its owner's drive", async () => {
    await render("/drive");
    await rowAction("Jordan Lee", "Delete for good…");
    expect(openDialog()?.textContent).toContain("Delete Jordan Lee's files?");
    await click(button("Delete for good", openDialog() ?? document));
    await until(() => !rowOf("Jordan Lee"), "the folder gone");
    expect(mock.handovers[0]?.removed_at).not.toBeNull();
  });
});

describe("uploads", () => {
  it("sends a file over tus through the app's transport and lists it", async () => {
    await render("/drive");
    await until(() => rowOf("Photos"), "the list");
    const input = document.querySelector<HTMLInputElement>("input[type=file]");
    const file = new File(["hello drive"], "hello.txt", { type: "text/plain" });
    await act(async () => {
      Object.defineProperty(input, "files", { value: [file], configurable: true });
      input?.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await until(() => rowOf("hello.txt"), "the uploaded file", 5000);
    expect(new TextDecoder().decode(stored("hello.txt")?.content)).toBe("hello drive");
    expect(mock.calls.some((call) => call.method === "PATCH" && call.path.startsWith("/api/v1/drive/uploads/"))).toBe(true);
    expect(document.querySelector(".drive-uploads")?.textContent).toContain("1 upload done");
  });

  it("goes on from where an earlier session stopped", async () => {
    const queue = new UploadQueue();
    const data = new Uint8Array(10).map((_, n) => 65 + n);
    const session = await mock.handle("POST", "/api/v1/drive/uploads", { "content-type": "application/json" }, new TextEncoder().encode(JSON.stringify({ name: "big.bin", size: 10 })));
    const id = (session.body as { id: string }).id;
    await mock.handle("PATCH", `/api/v1/drive/uploads/${encodeURIComponent(id)}`, { "upload-offset": "0" }, data.slice(0, 4));
    const done = new Promise<void>((resolve) => queue.onFinished(() => resolve()));
    queue.add([new File([data], "big.bin")], "personal", null);
    await done;
    const patches = mock.calls.filter((call) => call.method === "PATCH");
    expect(patches).toHaveLength(2);
    expect([...(stored("big.bin")?.content ?? [])]).toEqual([...data]);
  });

  it("asks when the name is taken, and replace keeps the old content as a version", async () => {
    const queue = new UploadQueue();
    queue.add([new File(["v2"], "Meeting notes.md")], "personal", null);
    await until(() => queue.snapshot()[0]?.state === "conflict", "the conflict");
    const done = new Promise<void>((resolve) => queue.onFinished(() => resolve()));
    queue.replace(queue.snapshot()[0]?.key ?? "");
    await done;
    const notes = stored("Meeting notes.md");
    expect(new TextDecoder().decode(notes?.content)).toBe("v2");
    expect(notes?.versions).toHaveLength(1);
  });

  it("cancels an upload and drops its session", async () => {
    const base = mock.transport();
    const gate = { open: false };
    const held = new Promise<void>((resolve) => {
      const check = () => (gate.open ? resolve() : setTimeout(check, 5));
      check();
    });
    useTransport({ ...base, request: async (method, path, headers, body) => (method === "PATCH" ? held.then(() => base.request(method, path, headers, body)) : base.request(method, path, headers, body)) });
    const queue = new UploadQueue();
    queue.add([new File(["x".repeat(20)], "cancel.txt")], "personal", null);
    await until(() => queue.snapshot()[0]?.uploadId, "a session");
    await queue.cancel(queue.snapshot()[0]?.key ?? "");
    gate.open = true;
    await wait(60);
    expect(queue.snapshot()[0]?.state).toBe("canceled");
    expect(mock.calls.some((call) => call.method === "DELETE" && call.path.startsWith("/api/v1/drive/uploads/"))).toBe(true);
    expect(stored("cancel.txt")).toBeUndefined();
  });
});

describe("sharing", () => {
  it("shares with a person, changes the role, removes them, and makes and deletes a link with a password", async () => {
    await render("/drive");
    await rowAction("Floor plan.pdf", "Share…");
    const dialog = await until(() => openDialog(), "the share dialog");
    await typeInto(labelled("Add people or groups", dialog), "Noor");
    await click(await until(() => byText("[role=option]", /Noor Haddad/), "Noor in the list"));
    await click(button("Share", dialog));
    await until(() => byText(".drive-share-row .drive-name", "Noor Haddad"), "Noor shared");
    const plan = stored("Floor plan.pdf");
    expect(mock.shares.get(plan?.id ?? "")?.[0]?.role).toBe("viewer");
    await choose(labelled("Role of Noor Haddad", dialog), "editor");
    await until(() => mock.shares.get(plan?.id ?? "")?.[0]?.role === "editor", "the new role");
    await click(labelled("Remove Noor Haddad", dialog));
    await click(button("Remove", openDialog() ?? document));
    await until(() => !byText(".drive-share-row .drive-name", "Noor Haddad"), "Noor removed");

    await click(button("Create link", dialog));
    await until(() => byText("dialog[open] h2", "Create a link"), "the link form");
    const linkForm = [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")].at(-1) as HTMLDialogElement;
    await typeInto(linkForm.querySelector("input[name=password]"), "s3cret!");
    await typeInto(linkForm.querySelector("input[name=expires]"), "2027-01-31");
    await act(async () => linkForm.querySelector("form")?.requestSubmit());
    await until(() => (mock.links.get(plan?.id ?? "")?.length ?? 0) === 2, "the new link");
    const made = mock.links.get(plan?.id ?? "")?.[1];
    expect(made?.has_password).toBe(true);
    expect(made?.expires_at?.startsWith("2027-01-31") || made?.expires_at?.startsWith("2027-02-01")).toBe(true);
    await until(() => byText(".drive-link-row", /password/), "the link row");
    await click(labelled("Delete link", dialog));
    await click(button("Delete link", [...document.querySelectorAll("dialog[open]")].at(-1) ?? document));
    await until(() => (mock.links.get(plan?.id ?? "")?.length ?? 0) === 1, "the link deleted");
  });

  it("shares with a team", async () => {
    await render("/drive");
    await rowAction("Receipts", "Share…");
    const dialog = await until(() => openDialog(), "the share dialog");
    await typeInto(labelled("Add people or groups", dialog), "design");
    await click(await until(() => byText("[role=option]", /Design team/), "the team"));
    await choose(labelled("Role for the people you add", dialog), "editor");
    await click(button("Share", dialog));
    await until(() => byText(".drive-share-row .drive-name", "Design team"), "the team shared");
    const share = mock.shares.get(stored("Receipts")?.id ?? "")?.[0];
    expect(share?.target.kind).toBe("group");
    expect(share?.role).toBe("editor");
  });

  it("lists what others shared, with who shared it", async () => {
    await render("/drive/shared");
    await until(() => rowOf("Shared plans"), "the shared folder");
    expect(rowOf("Shared plans")?.textContent).toContain("Shared by Sam Rivera");
    expect(rowOf("Roadmap.pdf")?.textContent).toContain("Shared by Noor Haddad");
  });
});

describe("shared drives", () => {
  it("creates a drive, adds a member and deletes the drive after its name is typed", async () => {
    await render("/drive/drives");
    await until(() => rowOf("Design"), "the drives");
    await click(button("New shared drive"));
    await typeInto(openDialog()?.querySelector("input[name=name]") ?? null, "Field kit");
    await typeInto(openDialog()?.querySelector("input[name=quota]") ?? null, "5");
    await submitDialog();
    const made = await until(() => [...mock.drives.values()].find((drive) => drive.name === "Field kit"), "the new drive");
    expect(made.quota_total).toBe(5 * 1024 ** 3);
    await until(() => window.location.pathname === paths.folder(made.id), "the new drive open");
    await click(await until(() => button("Members"), "Members"));
    const dialog = await until(() => openDialog(), "the members dialog");
    await typeInto(labelled("Add members", dialog), "Alex");
    await click(await until(() => byText("[role=option]", /Alex Chen/), "Alex"));
    await click(button("Add", dialog));
    await until(() => byText(".drive-share-row .drive-name", "Alex Chen"), "Alex added");
    expect(mock.members.get(made.id)?.map((member) => member.target.name)).toEqual(["Robin Park", "Alex Chen"]);
    await click(button("Done", dialog));

    await click(byText("a", "Shared drives"));
    await rowAction("Field kit", "Delete drive…");
    const confirm = await until(() => openDialog(), "the delete dialog");
    const submit = button("Delete drive", confirm) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await typeInto(confirm.querySelector("input[name=confirm]"), "Field kit");
    await submitDialog();
    await until(() => !mock.drives.has(made.id), "the drive deleted");
  });
});

describe("the file page", () => {
  it("previews text, takes comments with mentions, edits and deletes them", async () => {
    const notes = stored("Meeting notes.md");
    await render(paths.item(notes?.id ?? ""));
    await until(() => document.querySelector(".drive-text pre")?.textContent?.includes("Weekly meeting"), "the text");
    await click(await until(() => byText("[role=tab]", "Comments"), "the Comments tab"));
    const box = await until(() => labelled("New comment"), "the composer");
    await until(() => byText(".drive-muted", "No comments yet. Write the first one below."), "the empty comments line");
    await typeInto(box, `Looks good @[Sam Rivera](person:${mock.people[1]?.id})`);
    await act(async () => box.closest("form")?.requestSubmit());
    await until(() => byText(".drive-comment__body", /Looks good/), "the comment");
    expect(byText(".drive-comment__body", /Looks good/)?.querySelector(".ui-mention")?.textContent).toBe("@Sam Rivera");
    await click(labelled("Edit comment"));
    const edit = await until(() => labelled("Edit comment", document.querySelector(".drive-comment") ?? document) as HTMLTextAreaElement | null, "the edit box");
    await typeInto(edit.tagName === "TEXTAREA" ? edit : document.querySelector("textarea[aria-label='Edit comment']"), "Looks great");
    await act(async () => document.querySelector("textarea[aria-label='Edit comment']")?.closest("form")?.requestSubmit());
    await until(() => byText(".drive-comment__body", "Looks great"), "the edited comment");
    expect(mock.comments.get(notes?.id ?? "")?.[0]?.edited_at).not.toBeNull();
    await click(labelled("Delete comment"));
    await click(button("Delete", openDialog() ?? document));
    await until(() => !byText(".drive-comment__body", "Looks great"), "the comment deleted");
  });

  it("restores a version from the editor's Version history", async () => {
    const budget = stored("Budget 2027.xlsx");
    await render(paths.item(budget?.id ?? ""));
    await click(await until(() => labelled("File menu for Budget 2027.xlsx"), "the file menu"));
    await click(await until(() => byText("[role=menuitem]", "Version history"), "Version history"));
    const restore = await until(() => button("Restore"), "a version");
    await click(restore);
    await click(button("Restore", [...document.querySelectorAll("dialog[open]")].at(-1) ?? document));
    await until(() => budget?.versions.length === 2 && new TextDecoder().decode(budget.content) === "v2", "the restored content");
  });

  it("opens office files in their editor, and downloads through a short-lived link", async () => {
    const proposal = stored("Proposal draft.docx");
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    await render(paths.item(proposal?.id ?? ""));
    await until(() => document.querySelector(".dfr .dfr-name")?.textContent === "Proposal draft.docx", "the editor frame");
    await click(labelled("File menu for Proposal draft.docx"));
    await click(await until(() => byText("[role=menuitem]", "Download"), "Download"));
    await until(() => clicked.mock.calls.length > 0, "the download");
    expect(mock.calls.some((call) => call.method === "POST" && call.path.endsWith("/link"))).toBe(true);
    clicked.mockRestore();
  });

  it("opens a folder's item address as its list", async () => {
    const projects = stored("Projects");
    await render(paths.item(projects?.id ?? ""));
    await until(() => rowOf("Timeline.pdf"), "the folder's list");
    expect(window.location.pathname).toBe(paths.folder(projects?.drive_id ?? "", projects?.id));
  });
});

describe("search", () => {
  it("finds files by the words inside them, and by name only when asked", async () => {
    await render("/drive/search?q=chairs");
    await until(() => rowOf("Meeting notes.md"), "the content hit");
    expect(rowOf("Meeting notes.md")?.textContent).toContain("Order the new chairs");
    expect(rowOf("Chairs.pdf")).not.toBeNull();
    await click(labelled("Search inside files"));
    await until(() => !rowOf("Meeting notes.md"), "names only");
    expect(rowOf("Chairs.pdf")).not.toBeNull();
  });
});

describe("readiness", () => {
  it("shows admins the shared not-installed page with Install Drive, and installs", async () => {
    mock.mode = "not_installed";
    mock.status.phase = "absent";
    await render("/drive");
    await until(() => byText(".ui-state h2", "Drive is not installed yet"), "the state");
    expect(document.querySelector(".ui-page-header__title")?.textContent).toBe("Drive");
    expect(document.body.textContent).not.toContain("Ask an admin");
    expect(button("Choose the space for files first")).not.toBeNull();
    await click(await until(() => button("Install Drive"), "the install button"));
    await until(() => mock.status.phase === "installed", "installed");
    await until(() => rowOf("Photos"), "the drive after install", 4000);
  });

  it("keeps the install form, with its size, as the details page", async () => {
    mock.mode = "not_installed";
    mock.status.phase = "absent";
    await render("/drive");
    await click(await until(() => button("Choose the space for files first"), "the details link"));
    await until(() => document.querySelector("input[name=size]"), "the size field");
    expect(window.location.pathname).toBe(paths.admin());
  });

  it("tells members to ask an admin, with no action", async () => {
    mock.mode = "not_installed";
    await render("/drive", MEMBER);
    await until(() => byText(".ui-state h2", "Drive is not installed yet"), "the notice");
    expect(document.body.textContent).toContain("Ask an admin to install it.");
    expect(button("Install Drive")).toBeNull();
    expect(button("Choose the space for files first")).toBeNull();
  });

  it("tells a person without Drive access who to ask", async () => {
    const inner = mock.transport();
    // Every Drive read needs Drive access, the quota and the listing alike.
    useTransport({
      ...inner,
      request: (method, path, headers, body) =>
        path.startsWith("/api/v1/drive/")
          ? Promise.resolve({ status: 403, contentType: "application/json", body: new TextEncoder().encode(JSON.stringify({ error: { code: "forbidden", message: "no" } })) })
          : inner.request(method, path, headers, body),
    });
    await render("/drive", { ...MEMBER, permissions: [] });
    await until(() => byText(".ui-state h2", "You have no access to Drive yet"), "the no-access page");
    expect(document.body.textContent).toContain("Ask an admin to give you Drive access in Access.");
  });

  it("says Drive is starting, and tries again by itself", async () => {
    mock.mode = "not_ready";
    await render("/drive");
    await until(() => document.body.textContent?.includes("Drive is starting"), "starting");
    mock.mode = "on";
    await until(() => rowOf("Photos"), "the drive once ready");
  });

  it("lets an admin turn a stopped Drive on", async () => {
    mock.mode = "off";
    mock.status.enabled = false;
    await render("/drive");
    await click(await until(() => button("Turn Drive on"), "the button"));
    await until(() => rowOf("Photos"), "the drive");
  });

  it("says Drive is not installed on a server without the Drive module", async () => {
    mock.mode = "absent";
    await render("/drive");
    await until(() => byText(".ui-state h2", "Drive is not installed yet"), "the notice");
    expect(document.body.textContent).toContain("Update the server");
  });
});

/** The mock's transport with Drive's readiness probe held until `open`, or answered by `probe` instead; records each path. */
function holdProbe(probe?: () => { status: number; body: unknown }) {
  const inner = mock.transport();
  const asked: string[] = [];
  const gate: { open: () => void } = { open: () => undefined };
  const held = new Promise<void>((resolve) => {
    gate.open = resolve;
  });
  useTransport({
    ...inner,
    request: async (method, path, headers, body) => {
      asked.push(path.split("?")[0] ?? path);
      if (path.startsWith("/api/v1/drive/quota")) {
        await held;
        if (probe) {
          const reply = probe();
          return { status: reply.status, contentType: "application/json", body: new TextEncoder().encode(JSON.stringify(reply.body)) };
        }
      }
      return inner.request(method, path, headers, body);
    },
  });
  return { asked, open: () => act(async () => gate.open()) };
}

/** Opens My drive once, until it lists, and leaves it, as navigating away does. */
async function visitOnce(me = ADMIN) {
  await render("/drive", me);
  await until(() => rowOf("Photos"), "the first visit's list");
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
}

const answer = (status: number, code: string) => () => ({ status, body: { error: { code, message: code, hint: "" } } });

/** The mock's transport, with the quota and the listing answered by `quota` and `items` when given ("hold": never). */
function scripted(answers: { quota?: (() => { status: number; body: unknown }) | "hold"; items?: (() => { status: number; body: unknown }) | "hold" }) {
  const inner = mock.transport();
  const asked: string[] = [];
  useTransport({
    ...inner,
    request: async (method, path, headers, body) => {
      const bare = path.split("?")[0] ?? path;
      asked.push(bare);
      const given = bare === "/api/v1/drive/quota" ? answers.quota : bare === "/api/v1/drive/items" ? answers.items : undefined;
      if (given === "hold") return new Promise(() => undefined);
      if (given) {
        const reply = given();
        return { status: reply.status, contentType: "application/json", body: new TextEncoder().encode(JSON.stringify(reply.body)) };
      }
      return inner.request(method, path, headers, body);
    },
  });
  return asked;
}

describe("a second visit in the session", () => {
  it("shows the list at once from the last probe answer, and asks for it while the probe runs again", async () => {
    await visitOnce();
    const probe = holdProbe();
    await render("/drive");
    await until(() => rowOf("Photos"), "the list while the probe is out");
    expect(probe.asked).toContain("/api/v1/drive/quota");
    expect(probe.asked).toContain("/api/v1/drive/items");
    expect(document.querySelector(".drive-skeleton")).toBeNull();
    await probe.open();
    await wait(20);
    expect(rowOf("Photos")).not.toBeNull();
    // Shown from the kept answer, the folder view asks for its listing once.
    expect(probe.asked.filter((path) => path === "/api/v1/drive/items")).toHaveLength(1);
  });

  it("switches to the starting page when the probe now says Drive is starting", async () => {
    await visitOnce();
    const probe = holdProbe(answer(409, "drive_not_ready"));
    await render("/drive");
    await probe.open();
    await until(() => byText(".ui-state h2", "Drive is starting…"), "the starting page");
  });

  it("switches to the not-installed page when the probe now says so", async () => {
    await visitOnce();
    const probe = holdProbe(answer(404, "drive_not_installed"));
    await render("/drive");
    await probe.open();
    await until(() => byText(".ui-state h2", "Drive is not installed yet"), "the not-installed page");
  });

  it("switches to the no-access page when the probe now refuses", async () => {
    await visitOnce(MEMBER);
    const probe = holdProbe(answer(403, "forbidden"));
    await render("/drive", MEMBER);
    await probe.open();
    await until(() => byText(".ui-state h2", "You have no access to Drive yet"), "the no-access page");
  });

  it("lands on no access after the grant is revoked, without showing the last visit's files", async () => {
    await visitOnce(MEMBER);
    // The grant is gone: the quota and the listing now answer 403.
    scripted({ quota: answer(403, "forbidden"), items: answer(403, "forbidden") });
    let seen = false;
    const observer = new MutationObserver(() => {
      if (rowOf("Photos")) seen = true;
    });
    observer.observe(document.body, { childList: true, subtree: true });
    await render("/drive", MEMBER);
    await until(() => byText(".ui-state h2", "You have no access to Drive yet"), "the no-access page");
    observer.disconnect();
    expect(seen).toBe(false);
  });

  it("shows the off page, and no files, when Drive was turned off between visits", async () => {
    await visitOnce();
    scripted({ quota: answer(409, "drive_off"), items: answer(409, "drive_off") });
    let seen = false;
    const observer = new MutationObserver(() => {
      if (rowOf("Photos")) seen = true;
    });
    observer.observe(document.body, { childList: true, subtree: true });
    await render("/drive");
    await until(() => byText(".ui-state h2", "Drive is turned off"), "the off page");
    observer.disconnect();
    expect(seen).toBe(false);
  });

  it("keeps nothing for another person", async () => {
    await visitOnce();
    scripted({ quota: "hold", items: "hold" });
    await render("/drive", { ...MEMBER, id: "someone-else" });
    await wait(30);
    expect(document.querySelector(".drive-skeleton")).not.toBeNull();
    expect(rowOf("Photos")).toBeNull();
  });

  it("forgets the answers on sign-out", async () => {
    await visitOnce();
    forgetGates();
    scripted({ quota: "hold", items: "hold" });
    await render("/drive");
    await wait(30);
    expect(document.querySelector(".drive-skeleton")).not.toBeNull();
  });
});

describe("the first visit to a folder", () => {
  it("shows the folder once it lists, without waiting for the quota", async () => {
    const asked = scripted({ quota: "hold" });
    await render("/drive");
    await until(() => rowOf("Photos"), "the list while the quota is out");
    expect(asked).toContain("/api/v1/drive/quota");
    expect(asked.filter((path) => path === "/api/v1/drive/items")).toHaveLength(1);
  });

  it("shows the starting page when the listing says Drive is starting", async () => {
    scripted({ items: answer(409, "drive_not_ready") });
    await render("/drive");
    await until(() => byText(".ui-state h2", "Drive is starting…"), "the starting page");
  });

  it("shows the folder when only the quota says Drive is starting", async () => {
    scripted({ quota: answer(409, "drive_not_ready") });
    await render("/drive");
    await until(() => rowOf("Photos"), "the list");
    expect(byText(".ui-state h2", "Drive is starting…")).toBeNull();
  });

  it("shows the not-installed and no-access pages from the listing", async () => {
    scripted({ items: answer(404, "drive_not_installed") });
    await render("/drive");
    await until(() => byText(".ui-state h2", "Drive is not installed yet"), "the not-installed page");
    act(() => root?.unmount());
    root = null;
    document.body.innerHTML = "";
    forgetGates();
    scripted({ items: answer(403, "forbidden") });
    await render("/drive", MEMBER);
    await until(() => byText(".ui-state h2", "You have no access to Drive yet"), "the no-access page");
  });

  it("keeps a missing folder the folder's own: the page shows and says so", async () => {
    scripted({ items: answer(404, "not_found") });
    await render("/drive/drives/personal/nowhere");
    await until(() => byText("*", "This folder is not there, or you cannot open it."), "the folder's own error");
    expect(document.querySelector(".ui-state")).toBeNull();
  });
});

const casey = () => mock.handovers.find((one) => one.leaver_name === "Casey Morgan");

describe("pending hand-overs", () => {
  it("lists files waiting for someone on the Admin page and hands them to a person", async () => {
    await render(paths.admin());
    await until(() => byText(".drive-share-row .drive-name", "Casey Morgan"), "the pending hand-over");
    expect(document.body.textContent).toContain("Drive was turned off.");
    await click(button("Hand over…"));
    const dialog = await until(() => openDialog(), "the dialog");
    await typeInto(labelled("Who receives them", dialog), "Noor");
    await click(await until(() => byText("[role=option]", /Noor Haddad/), "Noor in the list"));
    await submitDialog();
    await until(() => casey()?.status === "open", "handed over");
    expect([casey()?.receiver_name, casey()?.folder_name]).toEqual(["Noor Haddad", "Casey Morgan"]);
    await until(() => !byText(".drive-share-row .drive-name", "Casey Morgan"), "no longer waiting");
  });

  it("discards one, deleting the person's drive", async () => {
    await render(paths.admin());
    await until(() => byText(".drive-share-row .drive-name", "Casey Morgan"), "the pending hand-over");
    const drive = casey()?.drive_id ?? "";
    await click(labelled("Discard Casey Morgan's files"));
    await click(button("Discard", openDialog() ?? document));
    await until(() => casey()?.status === "removed", "discarded");
    expect(mock.drives.has(drive)).toBe(false);
  });
});

describe("public links", () => {
  it("asks for the password, then lists the folder and downloads", async () => {
    const receipts = stored("Receipts");
    const made = await mock.handle("POST", `/api/v1/drive/items/${encodeURIComponent(receipts?.id ?? "")}/links`, { "content-type": "application/json" }, new TextEncoder().encode(JSON.stringify({ role: "edit", password: "pw" })));
    const token = (made.body as { id: string }).id;
    await render(paths.public(token));
    const field = await until(() => document.querySelector<HTMLInputElement>("input[type=password]"), "the password field");
    await typeInto(field, "nope");
    await act(async () => field.closest("form")?.requestSubmit());
    await until(() => document.body.textContent?.includes("That password is not right."), "the wrong password");
    await typeInto(document.querySelector("input[type=password]"), "pw");
    await act(async () => document.querySelector("input[type=password]")?.closest("form")?.requestSubmit());
    const link = await until(() => byText("a", "Chairs.pdf"), "the file");
    expect(link.getAttribute("href")).toContain("/content?path=%2FChairs.pdf&password=pw");
    expect(button("Add files")).not.toBeNull();
  });

  it("says when the link ends in Drive's own date format", async () => {
    const receipts = stored("Receipts");
    const made = await mock.handle("POST", `/api/v1/drive/items/${encodeURIComponent(receipts?.id ?? "")}/links`, { "content-type": "application/json" }, new TextEncoder().encode(JSON.stringify({ role: "view", expires_at: "2099-01-31T12:00:00Z" })));
    await render(paths.public((made.body as { id: string }).id));
    await until(() => byText("a", "Chairs.pdf"), "the file");
    expect(document.querySelector(".drive-public__head")?.textContent).toContain("This link works until Jan 31, 2099.");
  });
});

describe("phones", () => {
  it("shows every section as the kit's tabs on a phone, with the short names", async () => {
    phone(true);
    await render("/drive");
    await until(() => rowOf("Budget 2027.xlsx") ?? byText(".drive-namecell__link", "Budget 2027.xlsx"), "the list");
    const nav = document.querySelector(".drive-nav");
    expect([...(nav?.querySelectorAll("[role=tab]") ?? [])].map((tab) => tab.textContent)).toEqual(["My drive", "Shared", "Drives", "Trash", "Apps", "Admin"]);
    await click(byText(".drive-nav [role=tab]", "Trash"));
    await until(() => window.location.pathname === paths.trash(), "the trash");
    expect(document.querySelector(".drive-nav [aria-selected=true]")?.textContent).toBe("Trash");
  });

  it("opens a row's actions in a bottom sheet", async () => {
    phone(true);
    await render("/drive");
    const row = await until(() => rowOf("Budget 2027.xlsx"), "the list");
    await click(labelled("Actions for Budget 2027.xlsx", row));
    const sheet = await until(() => document.querySelector("dialog.ui-sheet[open]"), "the sheet");
    expect([...sheet.querySelectorAll(".drive-sheet__item")].map((item) => item.textContent)).toContain("Rename…");
    expect(button("New")).not.toBeNull();
    expect(button("New folder")).toBeNull();
  });
});
