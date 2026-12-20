import { describe, expect, test } from "bun:test";

import { internal } from "./index.ts";
import { kind } from "./web.ts";

function uuidFromU128(n: number): string {
  const hex = n.toString(16).padStart(32, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

describe("unfurl", () => {
  test("internal links are recognised", () => {
    const id = uuidFromU128(7);
    const domain = "work.example.com";
    expect(internal(domain, `/app/docs/ENG/${id}`)).toEqual({ page: id });
    expect(internal(domain, `/docs/ENG/${id}?x#y`)).toEqual({ page: id });
    expect(internal(domain, `https://WORK.example.com/d/${id}`)).toEqual({ page: id });
    expect(internal(domain, "https://work.example.com/app/chat")).toEqual({ page: null });
    expect(internal(domain, "/d/not-a-uuid")).toEqual({ page: null });
    expect(internal(domain, `https://other.example.com/d/${id}`)).toBeNull();
    expect(internal(null, `https://work.example.com/d/${id}`)).toBeNull();
    expect(internal(domain, `//work.example.com/d/${id}`)).toBeNull();
    expect(internal(domain, "mailto:x@example.com")).toBeNull();
  });

  test("kinds follow open graph", () => {
    expect(kind("Video.Movie")).toBe("video");
    expect(kind("article")).toBe("article");
    expect(kind("blog")).toBe("article");
    expect(kind("news")).toBe("article");
    expect(kind("profile")).toBe("profile");
    expect(kind("music.song")).toBe("website");
    expect(kind(null)).toBe("website");
  });
});
