// The main flows of the web app, as an admin and a member use them in two browsers.
// Run it after `run.sh`, or on its own against a server that is set up (or in setup mode, with a pairing code).
// See README.md for the environment variables.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type Browser, type BrowserContext, expect, type Page, test } from "@playwright/test";

const env = (name: string, fallback?: string): string => {
  const value = process.env[name] ?? fallback;
  if (value === undefined) throw new Error(`set ${name}`);
  return value;
};

const RUN = process.env.OMZ_E2E_RUN ?? `${Date.now()}`.slice(-6);
const ADMIN = {
  name: process.env.OMZ_E2E_ADMIN_NAME ?? "Ada Example",
  email: env("OMZ_E2E_ADMIN_EMAIL", "admin@example.com"),
  password: env("OMZ_E2E_ADMIN_PASSWORD"),
};
const MEMBER = { name: `Rowan Member ${RUN}`, email: `rowan.${RUN}@example.com`, password: "" };
const UPSTREAM = process.env.OMZ_E2E_UPSTREAM ?? "https://httpbin.org";
const SHOTS = process.env.OMZ_E2E_SHOTS;
// A 64x64 PNG used as a profile photo and a chat upload.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAABGUlEQVR42u2ZPQ7CMAyFU6t3QZwNiZ0TsCNxJ3YGxMxFGFiQ+Gnj95I4yvNIkf19sRvSMl2uj9RzWOo8JCABCUhAAhKQQMuYC+Xdpvvnh7e06UDgK/r7Ja7GXAe9nIZVpnd/v6yAj4biYK3oWQ7D/w7gSwhmGLsDrJ0EyaOzkAQkIIGOBVgnSiTP8COENwHMoJsYW0K8gdbwLqTsAbQRyqVh7WDMh/oX0+LRMu5biUWNPt4LlWPVNhoyiozQbn/4del8OnJrTaw/uv9AF5UhCDjQiRqQAIhO0bAI9Eg2Twe46GArLBS9I7+FondUsWj0ubWGOUrUXP6sihaTfn3dAUao1fKvrK7ngeACbednDYNGSAISkIAEoHgCVgZUHsrjLdwAAAAASUVORK5CYII=",
  "base64",
);

test.describe.configure({ mode: "serial" });

let photo = "";
test.beforeAll(() => {
  const dir = test.info().outputPath("fixtures");
  mkdirSync(dir, { recursive: true });
  photo = join(dir, "photo.png");
  writeFileSync(photo, PNG);
});

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
}

async function signIn(browser: Browser, who: { email: string; password: string }): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto("/");
  await page.getByLabel("Email").fill(who.email);
  await page.getByLabel("Password").fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("link", { name: "People" })).toBeVisible();
  return { context, page };
}

test("setup wizard, when the server is in setup mode", async ({ page, request }) => {
  const health = await (await request.get("/healthz")).json();
  test.skip(health.mode !== "setup", "the server is already set up");
  test.setTimeout(2_400_000);
  await page.goto("/");
  await page.getByLabel("Pairing code").fill(env("OMZ_E2E_PAIRING_CODE"));
  await shot(page, "setup-pair");
  await page.getByRole("button", { name: "Connect" }).click();
  // The wizard opens at whatever the server waits for, so a half-finished setup can be completed too.
  const heading = (name: string) => page.getByRole("heading", { name });
  const screens = {
    database: heading("Connect PostgreSQL"),
    domain: heading("Give the server a domain"),
    sso: page.getByRole("button", { name: "Later" }),
    admin: heading("Create the first admin"),
    done: page.getByText("Your workspace is ready"),
    stopped: heading("Setup stopped"),
  };
  for (;;) {
    await expect(Object.values(screens).reduce((any, next) => any.or(next)).first()).toBeVisible({ timeout: 1_800_000 });
    if (await screens.stopped.isVisible()) throw new Error(`setup stopped: ${await page.locator("main").innerText()}`);
    if (await screens.done.isVisible()) break;
    if (await screens.database.isVisible()) {
      await page.getByLabel("Connection string").fill(env("OMZ_E2E_DSN"));
      await page.getByRole("button", { name: "Connect" }).click();
      await expect(screens.database).toBeHidden({ timeout: 120_000 });
    } else if (await screens.domain.isVisible()) {
      await page.getByRole("button", { name: /Skip/ }).click();
      await expect(screens.domain).toBeHidden();
    } else if (await screens.sso.isVisible()) {
      await screens.sso.click();
      await expect(screens.sso).toBeHidden();
    } else if (await screens.admin.isVisible()) {
      await page.getByLabel("Name").fill(ADMIN.name);
      await page.getByLabel("Email").fill(ADMIN.email);
      await page.getByLabel("Password", { exact: true }).fill(ADMIN.password);
      await page.getByRole("button", { name: /Create/ }).click();
      await expect(screens.done).toBeVisible({ timeout: 120_000 });
    }
  }
  await shot(page, "setup-done");
});

test("people: departments, teams, a new person, the org chart and your own profile", async ({ browser }) => {
  const { context, page } = await signIn(browser, ADMIN);
  for (const [kind, label, name] of [
    ["departments", "Add department", `Research ${RUN}`],
    ["teams", "Add team", `Studio ${RUN}`],
  ] as const) {
    await page.goto(`/people/${kind}`);
    await page.getByRole("button", { name: label }).click();
    await page.getByLabel(kind === "teams" ? "Team name" : "Department name").fill(name);
    await page.getByLabel("Description").fill("Made by the end-to-end run.");
    await page.getByRole("button", { name: "Create" }).click();
    await expect(page.locator(".people-group-list button", { hasText: name })).toBeVisible();
  }
  await page.goto("/people/new");
  await page.getByLabel(/^Name/).fill(MEMBER.name);
  await page.getByLabel(/^Email/).fill(MEMBER.email);
  await page.getByLabel("Job title").fill("Research Engineer");
  await page.getByLabel("Department").selectOption({ label: `Research ${RUN}` });
  await page.getByLabel("Team").selectOption({ label: `Studio ${RUN}` });
  await page.getByLabel("Manager").selectOption({ label: ADMIN.name });
  await page.getByLabel("First sign-in").selectOption("invite");
  await page.getByRole("button", { name: "Add and get link" }).click();
  await expect(page.getByText(`${MEMBER.name} was added`)).toBeVisible({ timeout: 60_000 });
  const link = ((await page.locator(".people-invite-url").textContent()) ?? "").trim();
  expect(link).toMatch(/\/join\/[A-Za-z0-9_-]{16,}$/);
  await shot(page, "people-added");

  // The invite link signs the new person in once and makes them choose a password.
  const joining = await browser.newContext();
  const join = await joining.newPage();
  await join.goto(new URL(link).pathname);
  await expect(join.getByRole("heading", { name: /You've been invited to/ })).toBeVisible();
  await expect(join.getByLabel("Email")).toHaveValue(MEMBER.email);
  await shot(join, "join-invited");
  await join.getByRole("button", { name: "Continue" }).click();
  MEMBER.password = `Rowan-${RUN}-own-password`;
  await join.getByLabel("New password", { exact: true }).fill(MEMBER.password);
  await join.getByLabel("Confirm new password").fill(MEMBER.password);
  await join.getByRole("button", { name: "Save and sign in" }).click();
  const notNow = join.getByRole("button", { name: "Not now" });
  await expect(notNow.or(join.getByRole("link", { name: "People" }))).toBeVisible({ timeout: 30_000 });
  if (await notNow.isVisible()) await notNow.click();
  await expect(join.getByRole("link", { name: "People" })).toBeVisible();
  await join.goto(new URL(link).pathname);
  await expect(join.getByRole("heading", { name: "This invite link was already used" })).toBeVisible();
  await joining.close();

  // No department and no job title: the form leaves both out instead of sending them blank.
  const loner = { name: `Quinn Solo ${RUN}`, email: `quinn.${RUN}@example.com` };
  await page.goto("/people/new");
  await page.getByLabel(/^Name/).fill(loner.name);
  await page.getByLabel(/^Email/).fill(loner.email);
  await page.getByLabel("Department").selectOption({ label: "No department" });
  await page.getByLabel("First sign-in").selectOption("password");
  await page.getByRole("button", { name: "Add person" }).click();
  await expect(page.getByText(`${loner.name} was added`)).toBeVisible({ timeout: 60_000 });
  await expect(page.locator(".people-inline-error")).toHaveCount(0);

  await page.goto("/people/teams");
  await page.locator(".people-group-list button", { hasText: `Studio ${RUN}` }).click();
  await page.getByLabel("Lead").selectOption({ label: MEMBER.name });
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByLabel("Lead")).toHaveValue(/.+/);

  await page.goto("/people/org-chart");
  await expect(page.getByText(MEMBER.name).filter({ visible: true }).first()).toBeVisible();
  await shot(page, "people-org-chart");

  await page.goto("/people/me/edit");
  await page.getByLabel("Pronouns").fill("she/her");
  await page.locator("input[type=file][name=photo]").setInputFiles(photo);
  const crop = page.getByRole("button", { name: "Use this crop" });
  if (await crop.count()) await crop.click();
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("she/her").first()).toBeVisible();
  await page.reload();
  await expect(page.locator(".topbar__user img")).toBeVisible();
  await shot(page, "header-avatar-photo");
  await page.goto("/people");
  await page.getByPlaceholder("Search by name, title, or email").fill(MEMBER.email);
  await expect(page.locator(".people-directory").getByText(MEMBER.name).filter({ visible: true }).first()).toBeVisible();
  await shot(page, "people-directory");
  await context.close();
});

test("access: a custom role, assigned to a person and to a group, shows in effective access", async ({ browser }) => {
  const role = `reviewers-${RUN}`;
  const { context, page } = await signIn(browser, ADMIN);
  await page.goto("/access");
  await page.getByRole("tab", { name: "Roles", exact: true }).click();
  await page.getByRole("button", { name: "Create role" }).first().click();
  await page.getByLabel("Role name").fill(role);
  await page.getByLabel("Description").fill("Reviews docs and connections.");
  await page.getByLabel("Docs admin", { exact: true }).check();
  await page.getByLabel("Connections write", { exact: true }).check();
  await page.getByRole("button", { name: "Create role" }).last().click();
  await expect(page.getByText(role).first()).toBeVisible();
  await shot(page, "access-role");

  await page.getByRole("tab", { name: "People & roles" }).click();
  await page.getByLabel("Search people").fill(MEMBER.email);
  await page.locator(".access-person-select", { hasText: MEMBER.name }).click();
  await page.locator(".access-role-options").getByLabel(role, { exact: true }).check();
  await page.getByRole("button", { name: "Save roles" }).click();
  await expect(page.getByRole("row").filter({ hasText: "Docs" }).filter({ hasText: "Admin" }).filter({ hasText: role })).toBeVisible();
  await shot(page, "access-effective");

  await page.getByRole("tab", { name: /Groups/ }).click();
  await page.locator(".access-group-tree").getByText(`Studio ${RUN}`, { exact: true }).click();
  await page.locator(".access-role-options").getByLabel(role, { exact: true }).check();
  await page.getByRole("button", { name: "Save roles" }).click();
  await expect(page.locator(".access-role-options").getByLabel(role, { exact: true })).toBeChecked();
  await shot(page, "access-group");
  await context.close();
});

test("connections: add, request, approve, call through the proxy with an API key, see the call log", async ({ browser, playwright }) => {
  const slug = `echo-${RUN}`;
  const admin = await signIn(browser, ADMIN);
  const member = await signIn(browser, MEMBER);
  const a = admin.page;
  const m = member.page;

  await a.goto("/connections");
  await a.getByRole("button", { name: "Add connection" }).first().click();
  await a.getByLabel("Name").fill(`Echo ${RUN}`);
  await a.getByLabel("Slug").fill(slug);
  await a.getByLabel("Upstream base URL").fill(UPSTREAM);
  await a.locator("input[type=radio][value=header]").check();
  await a.getByLabel("Header name").fill("X-Api-Key");
  await a.getByLabel("Upstream secret").fill(`ui-secret-${RUN}`);
  await a.getByLabel("Description").fill("A public HTTP echo service.");
  await a.getByLabel("Find an approver").fill(ADMIN.name.split(" ")[0] ?? ADMIN.name);
  await a.getByRole("list", { name: "Matching people" }).getByRole("button", { name: new RegExp(ADMIN.name) }).first().click();
  await expect(a.getByRole("list", { name: "Chosen approvers" })).toContainText(ADMIN.name);
  await shot(a, "connections-approver-picker");
  await a.locator("form#connections-admin-form").evaluate((form: HTMLFormElement) => form.requestSubmit());
  await expect(a.getByText(`Echo ${RUN}`).first()).toBeVisible();

  await m.goto("/connections");
  await m.locator("article.connection-card", { hasText: `Echo ${RUN}` }).getByRole("button", { name: "Request access" }).click();
  await m.getByLabel("Reason for access").fill("Testing webhooks.");
  await m.getByRole("button", { name: "Send request" }).click();
  await expect(m.getByRole("dialog")).toHaveCount(0);

  await a.reload();
  await a.getByRole("tab", { name: /Requests/ }).click();
  await expect(a.getByRole("row", { name: new RegExp(slug) })).toContainText(MEMBER.name);
  await shot(a, "connections-requests-people");
  await a.getByRole("row", { name: new RegExp(slug) }).getByRole("button", { name: "Approve" }).click();
  await a.getByRole("tab", { name: "Grants" }).click();
  await expect(a.getByRole("row", { name: new RegExp(slug) }).first()).toContainText(MEMBER.name);
  await shot(a, "connections-grants-people");

  // Settings → API keys, as the member
  await m.goto("/settings/keys");
  await m.getByRole("button", { name: "New key" }).click();
  await m.getByLabel("Name").fill("e2e laptop");
  await m.getByRole("button", { name: "Create key" }).click();
  await expect(m.getByText("Key created")).toBeVisible();
  const token = ((await m.getByRole("dialog").locator("code").first().textContent()) ?? "").trim();
  await shot(m, "settings-key-created");
  await m.getByRole("button", { name: "Done" }).click();
  await expect(m.getByText("e2e laptop")).toBeVisible();

  const api = await playwright.request.newContext({ baseURL: test.info().project.use.baseURL, ignoreHTTPSErrors: true });
  const echoed = await api.get(`/api/v1/connections/${slug}/proxy/headers`, { headers: { Authorization: `Bearer ${token}` } });
  expect(echoed.status()).toBe(200);
  const headers = Object.fromEntries(Object.entries((await echoed.json()).headers as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
  expect(headers["x-api-key"]).toBe(`ui-secret-${RUN}`);
  await api.dispose();

  await a.goto("/connections");
  await a.getByRole("tab", { name: "Call log" }).click();
  await expect(a.getByRole("row", { name: new RegExp(slug) }).first()).toContainText(MEMBER.name);
  await shot(a, "connections-call-log");
  await admin.context.close();
  await member.context.close();
});

test("passwords: two vaults, Shared, a shared item the member decrypts", async ({ browser }) => {
  // The admin's vault outlives a run, so its master password must stay the same between runs.
  const masters = { admin: process.env.OMZ_E2E_ADMIN_MASTER ?? `${ADMIN.password}-vault`, member: `vault-member-${RUN}-pass` };
  const open = async (page: Page, master: string) => {
    await page.goto("/passwords");
    const setUp = page.getByText("Set up your vault");
    const unlock = page.getByText("Unlock your vault");
    const ready = page.getByRole("button", { name: "New item" });
    await expect(setUp.or(unlock).or(ready).first()).toBeVisible({ timeout: 60_000 });
    if (await setUp.count()) {
      await page.getByLabel("Master password").fill(master);
      await page.getByLabel("Repeat it").fill(master);
      await page.getByRole("button", { name: "Create vault" }).click();
    } else if (await unlock.count()) {
      await page.getByLabel("Master password").fill(master);
      await page.getByRole("button", { name: "Unlock" }).click();
    }
    await expect(ready).toBeVisible({ timeout: 90_000 });
  };
  const admin = await signIn(browser, ADMIN);
  const member = await signIn(browser, MEMBER);
  const a = admin.page;
  const m = member.page;
  const item = `Studio Wi-Fi ${RUN}`;
  const secret = `orbit-lantern-${RUN}`;

  await open(a, masters.admin);
  await a.getByRole("button", { name: "New item" }).click();
  await a.getByLabel("Name", { exact: true }).fill(item);
  await a.getByLabel("Username", { exact: true }).fill("guest");
  await a.getByLabel("Password", { exact: true }).fill(secret);
  await a.getByRole("button", { name: "Save" }).click();
  await expect(a.getByRole("row", { name: new RegExp(item) })).toBeVisible();

  await open(m, masters.member);

  await a.reload();
  await open(a, masters.admin);
  await a.getByRole("tab", { name: /Shared/ }).click();
  const give = a.getByRole("button", { name: "Give access" });
  await expect(give.first()).toBeVisible({ timeout: 30_000 });
  await give.first().click();
  await expect(give).toHaveCount(0, { timeout: 60_000 });
  await a.getByRole("tab", { name: /My vault/ }).click();
  await a.getByRole("row", { name: new RegExp(item) }).click();
  await a.getByRole("dialog").getByRole("button", { name: "Move to Shared" }).click();
  await a.getByRole("dialog").getByRole("button", { name: "Move to Shared" }).click();
  await a.getByRole("tab", { name: /Shared/ }).click();
  await expect(a.getByRole("row", { name: new RegExp(item) })).toBeVisible();
  await shot(a, "passwords-shared");

  await m.reload();
  await open(m, masters.member);
  await m.getByRole("tab", { name: /Shared/ }).click();
  await m.getByRole("row", { name: new RegExp(item) }).click();
  await m.getByRole("dialog").getByRole("button", { name: /Show|Reveal/ }).click();
  await expect(m.getByRole("dialog")).toContainText(secret);
  await shot(m, "passwords-member-decrypts");
  await admin.context.close();
  await member.context.close();
});

test("chat: a channel, live delivery, a reaction, a thread, an upload, a direct message and a profile", async ({ browser }) => {
  const channel = `launch-${RUN}`;
  const admin = await signIn(browser, ADMIN);
  const member = await signIn(browser, MEMBER);
  const a = admin.page;
  const m = member.page;
  const sideLink = (page: Page, name: string) =>
    page.locator(".chat-sidebar .chat-side-link").filter({ has: page.locator(".chat-side-name", { hasText: new RegExp(`^${name}$`) }) });
  const send = async (page: Page, text: string) => {
    const box = page.locator("textarea").last();
    await box.fill(text);
    await box.press("Enter");
  };

  await a.goto("/chat");
  await m.goto("/chat");
  await a.getByRole("button", { name: "Add channels" }).click();
  await a.getByRole("button", { name: "Create a channel" }).click();
  await a.getByPlaceholder("e.g. project-apollo").fill(channel);
  await a.getByPlaceholder("What is this channel about?").fill("Launch planning");
  await a.getByRole("button", { name: "Create", exact: true }).click();
  await expect(sideLink(a, channel)).toBeVisible();

  await m.getByRole("button", { name: "Add channels" }).click();
  await m.getByRole("button", { name: "Browse channels" }).click();
  await m.locator(".chat-browse-list li", { hasText: channel }).getByRole("button", { name: "Join" }).click();
  await m.keyboard.press("Escape");
  await sideLink(m, channel).click();
  await sideLink(a, channel).click();

  const hello = `Kickoff for ${RUN} is on Monday`;
  await a.getByLabel("Topic").fill("kickoff");
  await send(a, hello);
  await expect(m.getByText(hello)).toBeVisible({ timeout: 15_000 });
  await send(m, `Thanks! I will bring the plan for ${RUN}.`);
  await expect(a.getByText(`I will bring the plan for ${RUN}`)).toBeVisible({ timeout: 15_000 });

  const message = m.locator(".chat-msg", { hasText: hello }).first();
  await message.hover();
  await message.getByRole("button", { name: "Add reaction" }).last().click();
  await m.locator(".chat-emoji-picker .chat-emoji-cell").first().click();
  await expect(a.locator(".chat-msg", { hasText: hello }).first().locator("button", { hasText: "1" }).first()).toBeVisible({ timeout: 15_000 });

  const reply = a.locator(".chat-msg", { hasText: `I will bring the plan for ${RUN}` }).first();
  await reply.hover();
  await reply.getByRole("button", { name: "Reply in thread" }).click();
  await a.getByPlaceholder("Reply…").fill("Great, see you there.");
  await a.getByPlaceholder("Reply…").press("Enter");
  await expect(a.getByText("Great, see you there.").first()).toBeVisible();
  await shot(a, "chat-thread");
  await a.getByRole("button", { name: "Close thread" }).click().catch(() => undefined);

  await m.locator("textarea").last().fill("The plan: ");
  await m.locator("input[type=file]").last().setInputFiles(photo);
  await expect(m.locator("textarea").last()).toHaveValue(/user_uploads/, { timeout: 30_000 });
  await m.locator("textarea").last().press("Enter");
  await expect(a.locator(".chat-msg img").last()).toBeVisible({ timeout: 15_000 });

  await a.getByRole("button", { name: "New message" }).click();
  await a.getByLabel("Find people").fill(MEMBER.name);
  await a.locator(".chat-people-list button", { hasText: MEMBER.name }).click();
  await a.getByRole("button", { name: "Open conversation" }).click();
  await send(a, `A direct note for ${RUN}`);
  await m.locator(".chat-sidebar .chat-side-link", { hasText: ADMIN.name }).first().click();
  await expect(m.getByText(`A direct note for ${RUN}`)).toBeVisible({ timeout: 15_000 });
  await shot(m, "chat-dm");

  await m.getByRole("button", { name: "Edit profile" }).click();
  await m.locator("input[type=file][accept='image/*']").last().setInputFiles(photo);
  await m.getByPlaceholder("What's your status?").fill("Planning the launch");
  await m.getByRole("button", { name: "Save changes" }).click();
  await expect(m.getByText("Planning the launch").first()).toBeVisible();
  await admin.context.close();
  await member.context.close();
});

test("docs: turn the module on, a space, pages written in the editor, history", async ({ browser }) => {
  const { context, page } = await signIn(browser, ADMIN);
  await page.goto("/settings/modules");
  const docs = page.getByLabel("Docs enabled");
  if (!(await docs.isChecked())) await docs.click();
  await expect(docs).toBeChecked();
  await expect(page.getByRole("link", { name: "Docs" })).toBeVisible();

  await page.goto("/docs");
  await page.getByRole("button", { name: /Create your first space|New space/ }).first().click();
  await page.getByPlaceholder("Team handbook").fill(`Handbook ${RUN}`);
  await page.getByPlaceholder("What belongs in this space?").fill("How we work.");
  await page.getByRole("dialog").getByRole("button", { name: "Create space", exact: true }).click();
  await expect(page.getByRole("heading", { name: `Handbook ${RUN}` })).toBeVisible();

  await page.getByRole("button", { name: "Create page" }).first().click();
  await page.getByPlaceholder("Getting started").fill("Weekly rhythm");
  await page.getByRole("button", { name: "Create page" }).last().click();
  const editButton = page.getByRole("button", { name: "Edit", exact: true });
  const doneButton = page.getByRole("button", { name: "Done editing" });
  await expect(editButton.or(doneButton)).toBeVisible();
  if (await editButton.isVisible()) await editButton.click();
  await expect(doneButton).toBeVisible();
  const editor = page.locator(".ProseMirror").first();
  await editor.click();
  await page.keyboard.type("Planning happens on Mondays and demos on Fridays.");
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Bulleted list" }).click();
  await page.waitForTimeout(250);
  await page.keyboard.type("Write it down");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Ship small changes");
  await expect(page.getByText("All changes saved")).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Done editing" }).click();
  await shot(page, "docs-page");

  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.locator(".ProseMirror").first().click();
  await page.keyboard.press("Control+End");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Ask in chat when you are stuck.");
  await expect(page.getByText("All changes saved")).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Done editing" }).click();
  await page.getByRole("button", { name: "History" }).click();
  await expect(page.getByText("Version 1").first()).toBeVisible();
  await expect(page.getByLabel("Page revisions").getByRole("button").first()).toContainText("Current");
  await shot(page, "docs-history");
  await context.close();
});

test("docs: text typed right after a toolbar button survives save and reload", async ({ browser }) => {
  const { context, page } = await signIn(browser, ADMIN);
  await page.goto("/docs");
  await page.getByRole("button", { name: new RegExp(`Handbook ${RUN}`) }).click();
  await page.getByRole("button", { name: "Create page" }).first().click();
  await page.getByPlaceholder("Getting started").fill("Tricky text");
  await page.getByRole("button", { name: "Create page" }).last().click();
  const editButton = page.getByRole("button", { name: "Edit", exact: true });
  const doneButton = page.getByRole("button", { name: "Done editing" });
  await expect(editButton.or(doneButton)).toBeVisible();
  if (await editButton.isVisible()) await editButton.click();
  await page.locator(".ProseMirror").first().click();
  // A toolbar button that takes focus swallows the first keys typed after it, until the editor takes focus back.
  await page.evaluate(() => {
    const seen: string[] = [];
    Object.assign(window, { toolbarFocus: seen });
    document.addEventListener("focusin", (event) => {
      if (event.target instanceof Element && event.target.closest("[role=toolbar]")) seen.push(event.target.getAttribute("aria-label") ?? "");
    });
  });
  const typed = ["Monday: planning", "a: b: c", "http://x.y", "**bold**: text", "- [ ] task: x", "# Heading: sub", "key:value"];
  for (const button of ["Bulleted list", "Task list"]) {
    await page.getByRole("button", { name: button, exact: true }).click();
    for (const text of typed) {
      await page.keyboard.type(text);
      await page.keyboard.press("Enter");
    }
    await page.keyboard.press("Enter");
  }
  await page.getByRole("button", { name: "Heading", exact: true }).click();
  await page.keyboard.type("Monday: planning");
  expect(await page.evaluate(() => (window as unknown as { toolbarFocus: string[] }).toolbarFocus)).toEqual([]);
  await expect(page.getByText("All changes saved")).toBeVisible({ timeout: 15_000 });
  await doneButton.click();
  await page.reload();
  const shown = typed.map((text) => (text === "**bold**: text" ? "bold: text" : text));
  const editor = page.locator(".ProseMirror").first();
  await expect(editor.locator("ul:not([data-type]) > li")).toHaveText(shown);
  await expect(editor.locator("ul[data-type=taskList] > li > div")).toHaveText(shown);
  await expect(editor.locator("h2")).toHaveText("Monday: planning");
  await expect(editor.locator("li strong").first()).toHaveText("bold");
  await expect(editor.locator("li a[href='http://x.y']").first()).toHaveText("http://x.y");
  await context.close();
});

test("builder: a config API with fields, records, and a no-code page in the sidebar", async ({ browser }) => {
  const title = `Rooms ${RUN}`;
  const slug = `rooms-${RUN}`;
  const { context, page } = await signIn(browser, ADMIN);
  await page.goto("/builder");
  await page.getByRole("button", { name: "New API" }).first().click();
  await page.getByLabel("Title").fill(title);
  await page.getByLabel("Slug").fill(slug);
  await page.getByRole("button", { name: "Create" }).click();
  const rows = page.locator(".bd-fields__table tbody tr");
  const fields: [string, string, string?][] = [
    ["name", "string"],
    ["floor", "number"],
    ["kind", "enum", "meeting, focus, studio"],
  ];
  for (const [i, [name, type, values]] of fields.entries()) {
    if ((await rows.count()) <= i) await page.getByRole("button", { name: "Add field" }).click();
    const nameInput = rows.nth(i).getByLabel("Field name");
    await nameInput.fill(name);
    await nameInput.press("Enter");
    await rows.nth(i).getByLabel(`${name} type`).selectOption(type);
    if (values) {
      await rows.nth(i).getByLabel("Values").fill(values);
      await rows.nth(i).getByLabel("Values").blur();
    }
  }
  await rows.nth(0).getByLabel("name required").check();
  await page.locator(".bd-editor__head").getByRole("button", { name: "Save" }).click();
  await expect(page.locator(".bd-editor__head").getByText("Live")).toBeVisible();

  await page.getByRole("button", { name: "Records" }).click();
  for (const [name, floor, kind] of [["Atlas", "2", "meeting"], ["Quiet corner", "3", "focus"]] as const) {
    await page.getByRole("button", { name: "New", exact: true }).click();
    const form = page.getByRole("dialog");
    await form.getByLabel(/^name/i).fill(name);
    await form.getByLabel(/^floor/i).fill(floor);
    await form.getByLabel(/^kind/i).selectOption(kind);
    await form.getByRole("button", { name: "Create" }).click();
    await expect(page.getByRole("cell", { name, exact: true })).toBeVisible();
  }

  await page.goto("/builder/layout");
  await page.getByRole("button", { name: "Space", exact: true }).click();
  await page.getByRole("dialog").getByLabel("Title").fill(`Facilities ${RUN}`);
  await page.getByRole("dialog").getByRole("button", { name: "OK" }).click();
  await page.getByRole("button", { name: "New page" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Title").fill(`Rooms list ${RUN}`);
  await dialog.getByLabel("Show in space").selectOption({ label: `Facilities ${RUN}` });
  await dialog.getByLabel("View").selectOption({ label: "Table" });
  await dialog.getByLabel("API").selectOption({ label: title });
  await dialog.getByRole("button", { name: "Create page" }).click();
  await page.getByRole("button", { name: "Save layout" }).click();
  await expect(page.getByText("All changes saved")).toBeVisible();

  await page.goto("/");
  await page.getByRole("link", { name: `Rooms list ${RUN}` }).click();
  await expect(page.getByRole("cell", { name: "Quiet corner", exact: true })).toBeVisible();
  await shot(page, "builder-page");
  await context.close();
});

test("service module: its page in the app, a greeting, and Settings → Modules", async ({ browser }) => {
  const { context, page } = await signIn(browser, ADMIN);
  const modules = (await (await page.request.get("/api/modules")).json()) as { items: Array<{ id: string; kind?: string }> };
  test.skip(!modules.items.some((m) => m.id === "hello" && m.kind === "service"), "the Hello service module is not installed");
  await page.getByRole("link", { name: "Greetings" }).click();
  await expect(page.getByRole("heading", { name: "Greetings" })).toBeVisible();
  await expect(page.getByText(/The Hello service sees you as .* \(user\)/)).toBeVisible();
  const message = `Thanks for the review, run ${RUN}`;
  await page.getByLabel("Who to greet").selectOption({ index: 1 });
  await page.getByLabel("Message").fill(message);
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText(message)).toBeVisible();
  await shot(page, "service-greetings");

  await page.goto("/notifications");
  await expect(page.getByRole("list", { name: "Notifications" }).getByText(/says hello/).first()).toBeVisible();
  await shot(page, "service-notification");

  await page.goto("/settings/modules");
  const row = page.getByRole("listitem").filter({ hasText: "Hello" });
  await expect(row.getByText("Service module")).toBeVisible();
  await expect(page.getByRole("button", { name: "Install a service module" })).toBeVisible();
  await shot(page, "service-settings-modules");
  await page.getByRole("button", { name: "Install a service module" }).click();
  await expect(page.getByRole("dialog").getByLabel("Manifest URL or image")).toBeVisible();
  await shot(page, "service-install-dialog");
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  await context.close();
});
