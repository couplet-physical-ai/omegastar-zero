// @vitest-environment jsdom
// Comments against the in-memory Docs server: posting (optimistic, then confirmed, or rolled back with the hint),
// replies, @mentions that the schema accepts, resolve, reactions, inline threads, view-only, and live refresh.

import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectError } from "../../../host/connect";
import { FakeDocsServer, GRACE_ID } from "../../../data/fake";
import { setDocsTransport } from "../../../data/store";
import type { Anchor, Level, PersonRef } from "../../../data/types";
import { pmSchema } from "../../../schema/pm";
import type { DocEditorApi, InlineThread, SelectionInfo } from "../../../shell/editorApi";
import { CommentsPanel, startInlineComment, useCommentCount, useInlineThreads } from ".";
import { bodyToDraft, mentionQuery, textToBody } from "./body";
import { CommentBody, resolvedName } from "./CommentBody";
import { DocStatic } from "../../../editor/static";
import { NOT_LINKED } from "../../../editor/mentionText";
import { installCommentRoutes, seedComment } from "./fakeComments";
import { resetCommentsUi, setOrphans } from "./store";
import { fieldError, storedDrafts } from "../../../../../ui/form/testing";

const MARY_ID = "0190a000-0000-7000-8000-0000000000c3";
const GRACE: PersonRef = { id: "0190a000-0000-7000-8000-0000000000b2", email: "grace@example.com", name: "Grace Hopper", avatar_url: null };
const SEL: SelectionInfo = { text: "the boiler valve", empty: false, blockIds: ["bAAAAAAAAA"], from: 4, to: 20 };

let s: FakeDocsServer;
let pageId: string;
let seen: { active: (string | null)[]; threads: InlineThread[]; count: number };

function setup(level: Level = "comment") {
  s = new FakeDocsServer();
  installCommentRoutes(s);
  s.addSpace("ENG", "Engineering", level);
  pageId = s.addPage("ENG", "Boiler runbook").id;
  setDocsTransport(s);
}

function fakeApi(): DocEditorApi {
  return {
    addInlineCommentAnchor: vi.fn(() => ({ start: { item: { client: 1, clock: 4 } }, end: { item: { client: 1, clock: 20 } }, quote: "the boiler valve" })),
    getSelection: () => SEL,
    focus: vi.fn(),
  } as unknown as DocEditorApi;
}

function Harness({ api = null, selection = null, active: start = null }: { api?: DocEditorApi | null; selection?: SelectionInfo | null; active?: string | null }) {
  const [active, setActive] = useState<string | null>(start);
  const page = s.page(pageId);
  // oxlint-disable-next-line react/immutability -- mutates a value held for the component's lifetime on purpose, as in the Folio source
  seen.threads = useInlineThreads(pageId);
  // oxlint-disable-next-line react/immutability -- mutates a value held for the component's lifetime on purpose, as in the Folio source
  seen.count = useCommentCount(pageId);
  const onActive = (id: string | null) => {
    seen.active.push(id);
    setActive(id);
  };
  return <CommentsPanel page={page} api={api} selection={selection} activeThread={active} onActiveThread={onActive} />;
}

const box = (name: string | RegExp) => screen.getByRole("textbox", { name }) as HTMLTextAreaElement;
const type = (el: HTMLTextAreaElement, value: string) => fireEvent.change(el, { target: { value, selectionStart: value.length, selectionEnd: value.length } });
const send = (el: HTMLTextAreaElement) => fireEvent.keyDown(el, { key: "Enter", ctrlKey: true });
const thread = (id: string) => document.querySelector<HTMLElement>(`[data-thread="${id}"]`);
const validate = (body: unknown) => pmSchema().nodeFromJSON(body as Record<string, unknown>).check();

type Request = FakeDocsServer["request"];

/** Holds every person lookup (who a mention's id names) until the returned function is called; the rest answers. */
function holdPeople(): () => void {
  const held: { release?: () => void } = {};
  const gate = new Promise<void>((r) => {
    held.release = r;
  });
  const answer = s.request.bind(s) as (...a: Parameters<Request>) => Promise<unknown>;
  s.request = (async (...a: Parameters<Request>) => {
    if (a[0] === "GET" && a[1].startsWith("__root__/api/v1/people/")) await gate;
    return answer(...a);
  }) as Request;
  return () => held.release?.();
}

beforeEach(() => {
  sessionStorage.clear();
  resetCommentsUi();
  seen = { active: [], threads: [], count: -1 };
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  setDocsTransport(null);
});

describe("comment bodies", () => {
  it("one paragraph per line, picked mentions and bare links, all valid in the docs schema", () => {
    const body = textToBody("Thanks @Grace Hopper!\n\nSee https://example.com/x. Ping @Nobody", [{ id: GRACE_ID, label: "Grace Hopper" }]);
    expect(body.content?.map((p) => p.type)).toEqual(["paragraph", "paragraph", "paragraph"]);
    expect(body.content?.[0]!.content).toEqual([
      { type: "text", text: "Thanks " },
      { type: "mention", attrs: { id: GRACE_ID, label: "Grace Hopper" } },
      { type: "text", text: "!" },
    ]);
    expect(body.content?.[1]!.content).toBeUndefined();
    expect(body.content?.[2]!.content?.[1]).toEqual({ type: "text", text: "https://example.com/x", marks: [{ type: "link", attrs: { href: "https://example.com/x" } }] });
    expect(() => validate(body)).not.toThrow();
    expect(bodyToDraft(body).text).toBe("Thanks @Grace Hopper!\n\nSee https://example.com/x. Ping @Nobody");
    expect(mentionQuery("hi @gra", 7)).toEqual({ start: 3, q: "gra" });
    expect(mentionQuery("mail a@b", 8)).toBeNull();
  });

  it("mention identity (API.md §8): only a bare person id names someone; nothing is unwrapped or upgraded on read", () => {
    const MARY = "0190a000-0000-7000-8000-0000000000b2";
    const body = textToBody("Over to @Mary Jackson and @Old Grace", [{ id: MARY, label: "Mary Jackson" }, { id: "person:grace@example.com", label: "Old Grace" }]);
    expect(body.content?.[0]!.content).toEqual([
      { type: "text", text: "Over to " },
      { type: "mention", attrs: { id: MARY, label: "Mary Jackson" } },
      { type: "text", text: " and @Old Grace" },
    ]);
    expect(() => validate(body)).not.toThrow();
    expect(bodyToDraft(body)).toEqual({ text: "Over to @Mary Jackson and @Old Grace", mentions: [{ id: MARY, label: "Mary Jackson" }] });
    // Stored nodes whose id isn't a bare uuid read as naming nobody: never turned into a working mention.
    const stored = { type: "doc", content: [{ type: "paragraph", content: [
      { type: "mention", attrs: { id: `person:${MARY}`, email: null, label: "Wrapped" } },
      { type: "mention", attrs: { id: "person:grace@example.com", email: "grace@example.com", label: "Addressed" } },
      { type: "mention", attrs: { id: null, email: "grace@example.com", label: "Address only" } },
    ] }] };
    expect(bodyToDraft(stored).mentions).toEqual([]);
    const { container } = render(<CommentBody body={stored} text="" />);
    expect([...container.querySelectorAll(".cm-mention")]).toHaveLength(0);
    const none = [...container.querySelectorAll(".cm-mention-none")];
    expect(none.map((n) => n.firstChild?.textContent)).toEqual(["@Wrapped", "@Addressed", "@Address only"]);
    // The editor's sentence (views/inline NOT_LINKED), on hover and read out after the name.
    expect(none.every((n) => n.getAttribute("title") === "Not linked to a person, so no one is notified")).toBe(true);
    expect(none[0]!.textContent).toBe("@Wrapped, not linked to a person, so no one is notified");
    // A person id in capitals is still a person id (read lowercase, as the editor reads it); no email is written.
    const caps = { type: "doc", content: [{ type: "paragraph", content: [{ type: "mention", attrs: { id: MARY.toUpperCase(), email: null, label: "Mary" } }] }] };
    expect(bodyToDraft(caps).mentions).toEqual([{ id: MARY, label: "Mary" }]);
  });
});

describe("CommentsPanel", () => {
  beforeEach(() => setup());

  it("a server without the comments route (404) says so in one quiet line: no composer, no 'isn't available to you'", async () => {
    s.on("GET", /^\/pages\/[0-9a-f-]{36}\/comments$/, () => {
      throw new ConnectError({ status: 404, code: "not_found", message: "no route for /api/v1/docs/pages/x/comments" });
    });
    render(<Harness />);
    expect(await screen.findByText("Comments aren't available here yet.")).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Comment on this page" })).toBeNull();
    expect(screen.queryByText(/isn't available to you/)).toBeNull();
  });

  it("posts a page comment: shown at once, then confirmed by the server", async () => {
    render(<Harness />);
    await screen.findByText("No comments yet");
    s.latency = 40;
    const el = box("Comment on this page");
    // A box with no visible label: required is told by the attribute alone.
    expect(el.getAttribute("aria-required")).toBe("true");
    type(el, "Ship it on Friday");
    send(el);
    expect(screen.getByText("Ship it on Friday")).toBeTruthy();
    expect(screen.getByText("Sending…")).toBeTruthy();
    expect(el.value).toBe("");
    await waitFor(() => expect(screen.queryByText("Sending…")).toBeNull());
    expect(s.comments).toHaveLength(1);
    expect(s.comments[0]).toMatchObject({ kind: "page", body_text: "Ship it on Friday", parent_id: null });
    expect(() => validate(s.comments[0]!.body)).not.toThrow();
    expect(within(screen.getByRole("region", { name: "On this page" })).getByText("Ship it on Friday")).toBeTruthy();
    expect(seen.count).toBe(1);
  });

  it("a comment by an agent writing for no person (candidate A): the agent's name and glyph, no 'via', never 'Someone'", async () => {
    const SCRIBE = { id: "0190a000-0000-7000-8000-00000000a9e1", name: "Scribe" };
    const t = seedComment(s, pageId, { text: "Summary posted", author: null, agent: SCRIBE });
    render(<Harness />);
    await screen.findByText("Summary posted");
    const el = thread(t.id)!;
    expect(el.getAttribute("aria-label")).toBe("Comment by Scribe");
    expect(document.getElementById(el.getAttribute("aria-describedby")!)!.textContent).toBe("Summary posted");
    expect(el.querySelector(".cm-name")!.textContent).toBe("Scribe");
    expect(el.querySelector(".cm-via")).toBeNull();
    expect(el.querySelector(".dx-avatar-agent")).toBeTruthy();
    expect(el.textContent).not.toMatch(/Someone|undefined|null/);
    expect(box("Reply to Scribe")).toBeTruthy();
  });

  it("a comment stored without its audit entry (docs_write_unaudited): shown once, the box empty, nothing to send again", async () => {
    render(<Harness />);
    await screen.findByText("No comments yet");
    const el = box("Comment on this page");
    fireEvent.focus(el);
    type(el, "Audit-less note");
    s.unauditedNext = /^POST \/pages\/[^/]+\/comments$/;
    send(el);
    await waitFor(() => expect(document.querySelectorAll(".cm-thread")).toHaveLength(1));
    await screen.findByText("Audit-less note");
    await new Promise((r) => setTimeout(r, 30));
    expect([el.value, document.querySelectorAll(".cm-thread").length, s.comments.length]).toEqual(["", 1, 1]);
    expect(s.calls.filter((c) => /^POST \/pages\/[^/]+\/comments$/.test(c))).toHaveLength(1);
    expect(document.querySelector(".cm-error")).toBeNull();
    expect(screen.queryByRole("button", { name: /Try again|Retry/ })).toBeNull();
  });

  describe("a mention's name is the person its id resolves to, never the stored label", () => {
    const ALICE_LABEL = "Alice Jones";
    const said = (id: string, label = ALICE_LABEL) => {
      const body = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Ask " }, { type: "mention", attrs: { id, email: null, label } }] }] };
      return seedComment(s, pageId, { text: "Ask", body, body_text: `Ask @${label}` });
    };
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
    const chip = async (t: { id: string }, cls: string) => {
      await waitFor(() => expect(thread(t.id)?.querySelector(`.${cls}`)).toBeTruthy());
      return thread(t.id)!.querySelector<HTMLElement>(`.${cls}`)!;
    };

    it("the id resolves (label says someone else): the reader sees and hears the resolved name; the label only while it loads", async () => {
      const release = holdPeople();
      const t = said(GRACE_ID);
      render(<Harness />);
      const pending = await chip(t, "cm-mention");
      expect([pending.textContent, pending.getAttribute("aria-busy")]).toEqual([`@${ALICE_LABEL}`, "true"]);
      release();
      await waitFor(() => expect(thread(t.id)!.querySelector(".cm-mention")!.textContent).toBe("@Grace Hopper"));
      const el = thread(t.id)!.querySelector(".cm-mention")!;
      expect([el.getAttribute("aria-busy"), el.getAttribute("title")]).toEqual([null, null]);
      expect(thread(t.id)!.querySelector(".cm-body")!.textContent).not.toContain(ALICE_LABEL);
      // Spoken: the thread is described by the body as drawn (not body_text, which carries the stored label).
      const th = thread(t.id)!;
      expect([th.getAttribute("aria-label"), document.getElementById(th.getAttribute("aria-describedby")!)!.textContent]).toEqual(["Comment by Ada Lovelace", "Ask @Grace Hopper"]);
      // Editing it: the draft names the resolved person, with the same id.
      expect(bodyToDraft(t.body, t.body_text, resolvedName)).toEqual({ text: "Ask @Grace Hopper", mentions: [{ id: GRACE_ID, label: "Grace Hopper" }] });
    });

    it("legacy mentions that stored an address show none: the thread, its spoken text, the edit draft and the page reader", async () => {
      const ADDRESS = /[^\s@]+@[^\s@]+\.[a-z]{2,}/i;
      const body = { type: "doc", content: [{ type: "paragraph", content: [
        { type: "mention", attrs: { id: GRACE_ID, email: "grace@example.com", label: "" } },
        { type: "text", text: " " },
        { type: "mention", attrs: { id: null, email: "ada@example.com", label: "Ada" } },
        { type: "text", text: " " },
        { type: "mention", attrs: { id: null, email: "x@example.com", label: "" } },
      ] }] };
      const release = holdPeople();
      const t = seedComment(s, pageId, { text: "x", body, body_text: "@Grace Hopper @Ada @someone" });
      render(<Harness />);
      // While the id resolves, and after: never the address.
      const busy = await chip(t, "cm-mention");
      expect([busy.textContent, busy.getAttribute("aria-busy")]).toEqual(["@someone", "true"]);
      release();
      await waitFor(() => expect(thread(t.id)!.querySelector(".cm-mention")!.textContent).toBe("@Grace Hopper"));
      const th = thread(t.id)!;
      // Label-only and empty: grey, "@Label" / "@someone", said as naming nobody.
      expect([...th.querySelectorAll(".cm-mention-none")].map((e) => [e.firstChild!.textContent, e.getAttribute("title")])).toEqual([["@Ada", NOT_LINKED], ["@someone", NOT_LINKED]]);
      expect(th.textContent).not.toMatch(ADDRESS);
      expect(document.getElementById(th.getAttribute("aria-describedby")!)!.textContent).not.toMatch(ADDRESS);
      const draft = bodyToDraft(t.body, t.body_text, resolvedName);
      expect(draft.text).toBe("@Grace Hopper @Ada @someone");
      expect(JSON.stringify(draft)).not.toMatch(ADDRESS);
      // The page reader (DocStatic) draws the same nodes without one either.
      const page = render(<DocStatic doc={body} width="narrow" />);
      expect(page.container.textContent).not.toMatch(ADDRESS);
      expect(page.container.textContent).toContain("@Ada");
    });

    it("an id no one has: the stored label, marked like an id-less mention (names nobody this reader can verify)", async () => {
      const t = said("0190a000-0000-7000-8000-00000000dead");
      render(<Harness />);
      const el = await chip(t, "cm-mention-none");
      expect([el.firstChild?.textContent, el.getAttribute("title"), el.textContent]).toEqual([`@${ALICE_LABEL}`, "Docs can't confirm who this names", `@${ALICE_LABEL}, docs can't confirm who this names`]);
      expect(thread(t.id)!.querySelector(".cm-mention")).toBeNull();
    });

    it("a lookup the server refuses (403, 401, an outage): the same as unknown, nothing shown beyond the stored label", async () => {
      s.people.set(MARY_ID, { id: MARY_ID, email: "mary@example.com", name: "Mary Jackson", active: true });
      s.on("GET", /^__root__\/api\/v1\/people\//, () => {
        throw new ConnectError({ status: 403, code: "forbidden", message: "Mary Jackson <mary@example.com> is hidden", hint: "" });
      });
      const t = said(MARY_ID);
      render(<Harness />);
      const el = await chip(t, "cm-mention-none");
      expect(el.getAttribute("title")).toBe("Docs can't confirm who this names");
      expect(thread(t.id)!.textContent).not.toMatch(/Mary|mary@/);
    });

    it("a person not active in Omega Star: their resolved name (not the label), quiet, and nobody is told", async () => {
      s.people.set(MARY_ID, { id: MARY_ID, email: "mary@example.com", name: "Mary Jackson", active: false });
      const t = said(MARY_ID);
      render(<Harness />);
      const el = await chip(t, "cm-mention-none");
      expect([el.firstChild?.textContent, el.getAttribute("title")]).toEqual(["@Mary Jackson", "Not an active member, so no one is notified"]);
      expect(thread(t.id)!.textContent).not.toContain(ALICE_LABEL);
    });
  });

  it("replies to a thread, under its first comment", async () => {
    const root = seedComment(s, pageId, { text: "Who owns the valve?", author: GRACE });
    render(<Harness />);
    await screen.findByText("Who owns the valve?");
    const reply = box("Reply to Grace Hopper");
    expect(reply.getAttribute("aria-required")).toBe("true");
    fireEvent.focus(reply);
    type(reply, "Ops does");
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    await waitFor(() => expect(s.comments.find((c) => c.parent_id === root.id)?.body_text).toBe("Ops does"));
    const t = thread(root.id)!;
    expect(within(t).getByText("Ops does")).toBeTruthy();
    expect(seen.count).toBe(1);
  });

  it("an arrow pressed the moment the people arrive keeps its choice (no reset racing it on a busy box)", async () => {
    render(<Harness />);
    await screen.findByText("No comments yet");
    const el = box("Comment on this page");
    fireEvent.focus(el);
    let pressed = false;
    // The key lands in the same task as the list's first paint, before React's after-paint work.
    const watch = new MutationObserver(() => {
      if (pressed || !document.querySelector('[role="option"]')) return;
      pressed = true;
      fireEvent.keyDown(el, { key: "ArrowDown" });
    });
    watch.observe(document.body, { childList: true, subtree: true });
    type(el, "Thanks @a");
    await waitFor(() => expect(pressed).toBe(true));
    watch.disconnect();
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.getByRole("option", { name: /Grace Hopper/ }).getAttribute("aria-selected")).toBe("true");
  });

  it("@mention autocomplete: arrows and Enter pick a person; the body carries a mention node the schema accepts", async () => {
    render(<Harness />);
    await screen.findByText("No comments yet");
    const el = box("Comment on this page");
    fireEvent.focus(el);
    type(el, "Thanks @a");
    await screen.findByRole("option", { name: /Grace Hopper/ });
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([expect.stringContaining("Ada Lovelace"), expect.stringContaining("Grace Hopper")]);
    fireEvent.keyDown(el, { key: "ArrowDown" });
    expect(screen.getByRole("option", { name: /Grace Hopper/ }).getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(el, { key: "Enter" });
    expect(el.value).toBe("Thanks @Grace Hopper ");
    expect(screen.queryByRole("listbox")).toBeNull();
    type(el, "Thanks @Grace Hopper for the fix");
    send(el);
    await waitFor(() => expect(s.comments).toHaveLength(1));
    const body = s.comments[0]!.body as { content: { content: unknown[] }[] };
    // The bare person id the server resolves (a `person:` key would notify nobody); no email from an id-keyed row.
    expect(body.content[0]!.content).toContainEqual({ type: "mention", attrs: { id: GRACE_ID, label: "Grace Hopper" } });
    expect(() => validate(body)).not.toThrow();
    const mention = await screen.findByText("@Grace Hopper");
    expect(mention.className).toBe("cm-mention");
  });

  it("resolving hides a thread unless Resolved is on; Reopen brings it back", async () => {
    const t = seedComment(s, pageId, { text: "Typo in step 3", author: GRACE });
    render(<Harness />);
    await screen.findByText("Typo in step 3");
    fireEvent.click(within(thread(t.id)!).getByRole("button", { name: "Resolve" }));
    await waitFor(() => expect(screen.queryByText("Typo in step 3")).toBeNull());
    expect(s.comments[0]!.resolved?.by.id).toBe(s.me.id);
    expect(seen.count).toBe(0);
    const toggle = screen.getByRole("button", { name: /Resolved/ });
    fireEvent.click(toggle);
    const group = screen.getByRole("region", { name: "Resolved" });
    expect(within(group).getByText("Typo in step 3")).toBeTruthy();
    expect(within(group).getByText("by Ada Lovelace")).toBeTruthy();
    fireEvent.click(within(group).getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(within(screen.getByRole("region", { name: "On this page" })).getByText("Typo in step 3")).toBeTruthy());
    expect(s.comments[0]!.resolved).toBeNull();
  });

  it("reactions toggle (yours pressed) and the picker adds one", async () => {
    const t = seedComment(s, pageId, { text: "Valve swapped", author: GRACE, reactions: [{ emoji: "👍", count: 2, mine: false }] });
    render(<Harness />);
    await screen.findByText("Valve swapped");
    const thumbs = screen.getByRole("button", { name: "👍 2" });
    expect(thumbs.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(thumbs);
    expect(screen.getByRole("button", { name: "👍 3, including you" }).getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(s.comments[0]!.reactions).toEqual([{ emoji: "👍", count: 3, mine: true }]));
    fireEvent.click(screen.getByRole("button", { name: "👍 3, including you" }));
    await waitFor(() => expect(s.comments[0]!.reactions).toEqual([{ emoji: "👍", count: 2, mine: false }]));
    fireEvent.click(within(thread(t.id)!).getByRole("button", { name: "Add a reaction" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "React with 🎉" }));
    expect(screen.getByRole("button", { name: "🎉 1, including you" })).toBeTruthy();
    await waitFor(() => expect(s.comments[0]!.reactions.map((r) => r.emoji)).toEqual(["👍", "🎉"]));
  });

  it("starts an inline thread from the selection: anchored through the editor, highlighted, then posted with it", async () => {
    const api = fakeApi();
    render(<Harness api={api} selection={SEL} />);
    await screen.findByText("No comments yet");
    // What the page does when the editor's selection menu says Comment.
    act(() => void startInlineComment(api, pageId));
    expect(api.addInlineCommentAnchor).toHaveBeenCalledOnce();
    const el = box("Comment on the selected text");
    expect(document.activeElement).toBe(el);
    const draftId = seen.active.at(-1)!;
    expect(seen.threads).toEqual([{ id: draftId, anchor: expect.objectContaining({ quote: "the boiler valve" }), resolved: false }]);
    type(el, "Is this the right valve?");
    send(el);
    expect(within(screen.getByRole("region", { name: "In the text" })).getByText("the boiler valve")).toBeTruthy();
    await waitFor(() => expect(s.comments).toHaveLength(1));
    expect(s.comments[0]).toMatchObject({ id: draftId, kind: "inline", anchor: { quote: "the boiler valve", start: { item: { client: 1, clock: 4 } } } });
    await waitFor(() => expect(screen.queryByText("Sending…")).toBeNull());
    expect(seen.threads.map((t) => t.id)).toEqual([draftId]);
    expect(screen.queryByRole("textbox", { name: "Comment on the selected text" })).toBeNull();
  });

  it("Escape on a new inline thread drops it and puts focus back in the text it was about", async () => {
    const api = fakeApi();
    render(<Harness api={api} selection={SEL} />);
    await screen.findByText("No comments yet");
    act(() => void startInlineComment(api, pageId));
    const el = box("Comment on the selected text");
    fireEvent.keyDown(el, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "Comment on the selected text" })).toBeNull();
    expect(seen.threads).toEqual([]);
    expect(api.focus).toHaveBeenCalledOnce();
  });

  it("inline threads the editor's resolver can't place stay readable, and still go to the editor (text may come back)", async () => {
    const c = seedComment(s, pageId, { text: "Old note", kind: "inline", anchor: { start: {}, end: {}, quote: "gone words" }, author: GRACE });
    render(<Harness />);
    await screen.findByText("Old note");
    expect(screen.getByText("gone words")).toBeTruthy();
    act(() => setOrphans(pageId, [c.thread_id]));
    expect(screen.getByText("The text this was about was removed")).toBeTruthy();
    expect(screen.queryByText("gone words")).toBeNull();
    expect(seen.threads.map((t) => t.id)).toEqual([c.thread_id]);
    act(() => setOrphans(pageId, []));
    expect(screen.getByText("gone words")).toBeTruthy();
  });

  it("a new thread keeps the editor's whole anchor (blockId and offset too), the quote capped at 2000", async () => {
    const api = { ...fakeApi(), addInlineCommentAnchor: vi.fn(() => ({ start: { a: 1 }, end: { b: 2 }, quote: "q".repeat(2500), blockId: "b-123", offset: 7 })) } as unknown as DocEditorApi;
    render(<Harness api={api} selection={SEL} />);
    await screen.findByText("No comments yet");
    act(() => void startInlineComment(api, pageId));
    const anchor = seen.threads[0]!.anchor as Anchor;
    expect(anchor).toMatchObject({ start: { a: 1 }, end: { b: 2 }, blockId: "b-123", offset: 7 });
    expect(anchor.quote).toHaveLength(2000);
  });

  it("an SSE comment event refreshes the list", async () => {
    render(<Harness />);
    await screen.findByText("No comments yet");
    const c = seedComment(s, pageId, { text: "Posted from the desktop app", author: GRACE });
    act(() => s.emit("comment", { page_id: pageId, comment_id: c.id, thread_id: c.id, op: "created" }));
    expect(await screen.findByText("Posted from the desktop app")).toBeTruthy();
  });

  it("a refused post rolls back and shows the server's hint, keeping what was typed", async () => {
    render(<Harness />);
    await screen.findByText("No comments yet");
    s.latency = 20;
    s.failNext = { match: /^POST \/pages\/.*\/comments$/, error: new ConnectError({ status: 403, code: "docs_level_required", message: "Commenting needs comment access", hint: "Ask a space admin for comment access." }) };
    const el = box("Comment on this page");
    type(el, "Can we skip step 4?");
    send(el);
    expect(screen.getByText("Can we skip step 4?")).toBeTruthy();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Ask a space admin for comment access."));
    expect(screen.queryByText("Sending…")).toBeNull();
    expect(screen.getByText("No comments yet")).toBeTruthy();
    expect(el.value).toBe("Can we skip step 4?");
    expect(s.comments).toHaveLength(0);
  });

  it("a refusal that names the body shows under the box; the text stays, survives a reload, and goes once posted", async () => {
    const view = render(<Harness />);
    await screen.findByText("No comments yet");
    s.failNext = {
      match: /^POST \/pages\/.*\/comments$/,
      error: new ConnectError({ status: 422, code: "docs_invalid_content", message: "a comment body is at most 64 KiB", hint: "Put anything longer on a page and link it.", fields: { body: "A comment holds at most 64 KiB of text" } }),
    };
    let el = box("Comment on this page");
    type(el, "Pressure readings for every valve");
    send(el);
    await waitFor(() => expect(fieldError(el)).toBe("A comment holds at most 64 KiB of text."));
    expect(el.getAttribute("aria-invalid")).toBe("true");
    expect(el.value).toBe("Pressure readings for every valve");
    expect(storedDrafts()).toContain("Pressure readings for every valve");
    expect(s.comments).toHaveLength(0);

    view.unmount();
    render(<Harness />);
    await screen.findByText("No comments yet");
    el = box("Comment on this page");
    expect(el.value).toBe("Pressure readings for every valve");
    send(el);
    await waitFor(() => expect(s.comments).toHaveLength(1));
    expect(s.comments[0]!.body_text).toBe("Pressure readings for every valve");
    await waitFor(() => expect(storedDrafts()).toBe(""));
    expect(el.value).toBe("");
  });

  it("checks a comment's size on the page before it is sent", async () => {
    render(<Harness />);
    await screen.findByText("No comments yet");
    const el = box("Comment on this page");
    type(el, "x".repeat(70 * 1024));
    send(el);
    await waitFor(() => expect(fieldError(el)).toBe("A comment can be at most 64 KB. Put anything longer on a page and link it."));
    expect(el.value).toHaveLength(70 * 1024);
    expect(s.calls.filter((c) => /^POST \/pages\/[^/]+\/comments$/.test(c))).toHaveLength(0);
  });

  it("edits and deletes your own comment", async () => {
    const t = seedComment(s, pageId, { text: "Valve is 3/4 inch" });
    render(<Harness />);
    await screen.findByText("Valve is 3/4 inch");
    fireEvent.click(within(thread(t.id)!).getByRole("button", { name: "More actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    const el = box("Edit comment");
    expect(el.getAttribute("aria-required")).toBe("true");
    expect(el.value).toBe("Valve is 3/4 inch");
    type(el, "Valve is 1 inch");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Valve is 1 inch");
    expect(screen.getByText("edited")).toBeTruthy();
    expect(s.comments[0]!.body_text).toBe("Valve is 1 inch");
    fireEvent.click(within(thread(t.id)!).getByRole("button", { name: "More actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByText("Valve is 1 inch")).toBeNull());
    expect(s.comments[0]!.deleted).toBe(true);
  });

  it("follows the active thread: a click reports it; one set from outside (thread or comment id) scrolls into view and takes focus", async () => {
    const a = seedComment(s, pageId, { text: "First", author: GRACE });
    const b = seedComment(s, pageId, { text: "Second", author: GRACE, resolved: { at: new Date().toISOString(), by: GRACE } });
    const view = render(<Harness />);
    await screen.findByText("First");
    fireEvent.click(screen.getByText("First"));
    expect(seen.active.at(-1)).toBe(a.id);
    view.unmount();
    const reply = seedComment(s, pageId, { text: "Agreed", parent_id: b.id });
    render(<Harness active={reply.id} />);
    await waitFor(() => expect(document.activeElement).toBe(thread(b.id)));
    expect(screen.getByRole("region", { name: "Resolved" })).toBeTruthy();
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
  });
});

describe("view access", () => {
  beforeEach(() => setup("view"));

  it("reads only: no comment box, a way to ask, reactions shown but not pressable", async () => {
    seedComment(s, pageId, { text: "Read me", author: GRACE, reactions: [{ emoji: "👀", count: 1, mine: false }] });
    render(<Harness />);
    await screen.findByText("Read me");
    expect(screen.getByText("You can view this page. Ask for comment access to join in.")).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: /^Comment on|^Reply/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /👀/ })).toBeNull();
    expect(screen.getByRole("img", { name: "👀 1" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Resolve" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Ask for comment access" }));
    await screen.findByText(/Asked\./);
    expect(s.calls).toContain(`POST /pages/${pageId}/access-requests`);
  });
});

// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
