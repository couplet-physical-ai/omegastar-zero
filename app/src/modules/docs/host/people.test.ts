// @vitest-environment jsdom
// The editor's `@` menu on the app's people source.
// host/people.ts hands ui/peopleSearch.ts (the People directory, ranked as every picker ranks it) to the editor.
// Here the editor's suggest feature runs over it against a fake /api/v1/people.
import "../editor/testing/setup";
import { afterEach, describe, expect, it } from "vitest";
import type { Editor } from "@tiptap/core";
import { useTransport } from "../../../api/client";
import { type Transport, webTransport } from "../../../api/transport";
import { rankPeople, recentPeople } from "../../../ui/peopleSearch";
import { inlineTypes, makeEditor, openMenu, press, settle, typeText } from "../editor/impl/features/inline/testkit";
import { suggestStore } from "../editor/impl/suggest";
import { recentPeopleHits, rememberPersonHit, searchPeopleHits } from "./people";

const ADA = { id: "0198a4c2-5b7e-7d3f-9a1b-2c3d4e5f6a71", name: "Ada Lovelace", email: "ada@example.com", title: "Analyst", photo_url: "/api/v1/people/0198a4c2-5b7e-7d3f-9a1b-2c3d4e5f6a71/photo", active: true };
const ADAM = { id: "0198a4c2-5b7e-7d3f-9a1b-2c3d4e5f6a72", name: "Adam Smith", email: "adam@example.com", title: null, photo_url: null, active: true };
const BOB = { id: "0198a4c2-5b7e-7d3f-9a1b-2c3d4e5f6a73", name: "Bob Adams", email: "bob@example.com", title: null, photo_url: null, active: true };

const json = (v: unknown) => Promise.resolve({ status: 200, contentType: "application/json", body: new TextEncoder().encode(JSON.stringify(v)) });

/** A fake People API: the list answers every query with these people; a person path answers that one. */
function serve(asked: string[]): Transport {
  return {
    request: (_method, path) => {
      asked.push(path);
      const one = [ADA, ADAM, BOB].find((p) => path.endsWith(`/people/${p.id}`));
      return one ? json(one) : json({ items: [BOB, ADAM, ADA], next_cursor: null });
    },
    stream: () => () => undefined,
    url: (path) => path,
    blobUrl: (path) => Promise.resolve(path),
  };
}

const services = { searchPeople: searchPeopleHits, recentPeople: recentPeopleHits, rememberPerson: rememberPersonHit };
let editor: Editor | null = null;
afterEach(() => {
  editor?.destroy();
  editor = null;
  localStorage.clear();
  useTransport(webTransport);
});

describe("mentions on the app's people source", () => {
  it("`@ada` lists the directory's people in the picker ranking, and picking one stores a linked mention", async () => {
    const asked: string[] = [];
    useTransport(serve(asked));
    editor = makeEditor(undefined, services);
    typeText(editor, "hi @ada");
    expect(openMenu()).toBe("mention");
    await settle(300);
    expect(asked.some((p) => p.startsWith("/api/v1/people"))).toBe(true);
    const ranked = rankPeople("ada", [BOB, ADAM, ADA]);
    expect(ranked.at(-1)).toBe(BOB);
    expect(suggestStore.get()?.items.map((i) => i.label)).toEqual(ranked.map((p) => p.name));
    expect(press(editor, "Enter")).toBe(true);
    expect(inlineTypes(editor)).toEqual(["text:hi ", "mention", "text: "]);
    expect(editor.state.doc.firstChild!.child(1).attrs).toMatchObject({ id: ranked[0]!.id, email: null, label: ranked[0]!.name });
  });

  it("a picked person joins the recent people every picker offers, and a bare `@` offers them first", async () => {
    useTransport(serve([]));
    editor = makeEditor(undefined, services);
    typeText(editor, "@lovelace");
    await settle(300);
    press(editor, "Enter");
    expect(recentPeople().map((p) => p.id)).toEqual([ADA.id]);
    typeText(editor, "and @");
    await settle(0);
    expect(suggestStore.get()?.items.map((i) => [i.label, i.group])).toEqual([["Ada Lovelace", "Recent"]]);
  });

  it("a query that is a person id looks that person up, as the editor asks who a mention names", async () => {
    const asked: string[] = [];
    useTransport(serve(asked));
    const hits = await searchPeopleHits(ADA.id.toUpperCase());
    expect(hits.map((h) => [h.id, h.name, h.email])).toEqual([[ADA.id, "Ada Lovelace", "ada@example.com"]]);
    expect(asked).toEqual([`/api/v1/people/${ADA.id}`]);
  });
});
