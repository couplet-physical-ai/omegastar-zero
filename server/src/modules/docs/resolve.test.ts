import { describe, expect, test } from "bun:test";

import { newId, queryFromUri, SerdeError } from "../../core/index.ts";

import { ResolveQueryParams, Target, target } from "./resolve.ts";

describe("resolve", () => {
  test("links name their pages", () => {
    const id = newId();
    for (const link of [
      id,
      ` ${id} `,
      `/docs/pages/${id}`,
      `https://omz.example.org/docs/pages/${id}/history#h-abc`,
      `https://omz.example.org/docs/d/${id}`,
      `/app/docs/ENG/${id}#h-abc`,
      `https://omz.example.org/app/docs/_/${id}?x=1`,
      `omegastar://docs/ENG/${id}`,
      `https://omz.example.org/d/${id}`,
    ]) {
      expect([link, target(link)]).toEqual([link, Target.Page(id)]);
    }
    for (const none of [
      "https://example.com/somewhere",
      "/docs/pages/not-an-id",
      "/docs/spaces/ENG",
      "/docs/eng-docs",
      "/app/docs",
      "/app/docs/eng-docs/not-an-id",
      "",
    ]) {
      expect([none, target(none)]).toEqual([none, null]);
    }
    for (const [link, key] of [
      ["/app/docs/eng-docs", "eng-docs"],
      ["https://omz.example.org/app/docs/ENG?x=1", "ENG"],
      ["omegastar://docs/eng-docs#top", "eng-docs"],
    ] as const) {
      expect([link, target(link)]).toEqual([link, Target.Space(key)]);
    }
  });

  // TS-only: `Query<ResolveQuery>` as serde_urlencoded reads it.
  test("the resolve query is an Option<String> url", () => {
    expect(queryFromUri("/r", ResolveQueryParams).url).toBeUndefined();
    expect(queryFromUri("/r?url=a%26b&x=1", ResolveQueryParams).url).toBe("a&b");
    expect(() => queryFromUri("/r?url=a&url=b", ResolveQueryParams)).toThrow(SerdeError);
  });
});
