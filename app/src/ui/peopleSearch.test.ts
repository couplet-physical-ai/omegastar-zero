import { afterEach, describe, expect, it } from "vitest";

import { useTransport } from "../api/client";
import { type Transport, webTransport } from "../api/transport";
import { fold, lookupPersonByEmail, rankPeople, scorePerson, searchPeople } from "./peopleSearch";

const person = (name: string, email: string, title: string | null = null) => ({ name, email, title });

function serve(items: object[], asked: string[] = []): Transport {
  return {
    request: (_method, path) => {
      asked.push(path);
      return Promise.resolve({ status: 200, contentType: "application/json", body: new TextEncoder().encode(JSON.stringify({ items, next_cursor: null })) });
    },
    stream: () => () => undefined,
    url: (path) => path,
    blobUrl: (path) => Promise.resolve(path),
  };
}

afterEach(() => useTransport(webTransport));

describe("rankPeople", () => {
  const people = [
    person("Bob Adams", "bob@example.org", "Account manager"),
    person("Ada Lovelace", "ada@example.org", "Analyst"),
    person("Adam Smith", "asmith@example.org"),
    person("Zoë Ward", "zoe@example.org", "Head of data"),
    person("Grace Hopper", "gh@example.org", "Admiral"),
  ];
  const names = (query: string) => rankPeople(query, people).map((entry) => entry.name);

  it("puts names that start with the query first, then word starts, then the rest", () => {
    expect(names("ada")).toEqual(["Ada Lovelace", "Adam Smith", "Bob Adams"]);
    expect(names("ad")).toEqual(["Ada Lovelace", "Adam Smith", "Bob Adams", "Zoë Ward", "Grace Hopper"]);
  });

  it("needs every word to match, in any field", () => {
    expect(names("ada love")).toEqual(["Ada Lovelace"]);
    expect(names("grace admiral")).toEqual(["Grace Hopper"]);
    expect(names("ada hopper")).toEqual([]);
  });

  it("matches emails, accents and letters in order", () => {
    expect(names("asmith")).toEqual(["Adam Smith"]);
    expect(names("zoe")).toEqual(["Zoë Ward"]);
    expect(names("grhp")).toEqual(["Grace Hopper"]);
  });

  it("keeps the given order for equal scores and everyone for an empty query", () => {
    expect(names("")).toHaveLength(people.length);
    expect(scorePerson("q", person("Ada", "ada@example.org"))).toBe(0);
    expect(fold("Zoë ÅSE")).toBe("zoe ase");
  });
});

describe("searchPeople", () => {
  it("asks the server for the longest word and ranks the answer by every word", async () => {
    const asked: string[] = [];
    useTransport(serve([
      { id: "1", name: "Lovelace Bob", email: "bob@example.org" },
      { id: "2", name: "Ada Lovelace", email: "ada@example.org", title: "Analyst" },
    ], asked));
    const found = await searchPeople("ada lovelace");
    expect(asked[0]).toContain("q=lovelace");
    expect(asked[0]).toContain("active=true");
    expect(found.map((entry) => entry.id)).toEqual(["2"]);
    expect(found[0]?.photo_url).toBe("/api/v1/people/2/photo");
  });

  it("asks nothing for a blank query", async () => {
    const asked: string[] = [];
    useTransport(serve([], asked));
    expect(await searchPeople("  ")).toEqual([]);
    expect(asked).toEqual([]);
  });
});

describe("lookupPersonByEmail", () => {
  it("finds the exact email, without case", async () => {
    useTransport(serve([
      { id: "1", name: "Ada B", email: "ada.b@example.org" },
      { id: "2", name: "Ada Lovelace", email: "Ada@Example.org" },
    ]));
    expect((await lookupPersonByEmail("ADA@example.org"))?.id).toBe("2");
    expect(await lookupPersonByEmail("nobody@example.org")).toBeNull();
  });
});
