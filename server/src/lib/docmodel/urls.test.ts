import { describe, expect, test } from "bun:test";
import { embedProvider, host, readUrl, scheme, site, target } from "./urls.ts";

describe("urls::tests", () => {
  test("schemes_and_providers", () => {
    expect(scheme("JavaScript:x")).toBe("javascript");
    expect(scheme("/a:b")).toBeUndefined();
    expect(scheme("a#b:c")).toBeUndefined();
    expect(embedProvider("https://www.youtube.com/watch?v=1")).toBe("youtube");
    expect(embedProvider("https://docs.google.com/spreadsheets/d/1")).toBe("gsheets");
    expect(embedProvider("http://www.youtube.com/watch?v=1")).toBeUndefined();
    expect(embedProvider("https://evil-youtube.com/x")).toBeUndefined();
    expect(embedProvider("https://youtube.com.evil.io/x")).toBeUndefined();
    expect(embedProvider("https://user@youtube.com/x")).toBeUndefined();
  });
});

// Not in the Rust crate: the glue that keeps the WHATWG URL parser's reading to the host the text shows.
describe("urls glue", () => {
  test("hosts_read_as_written", () => {
    expect(host("HTTPS://www.YouTube.COM:443/x")).toBe("www.youtube.com");
    expect(host("omegastar://Doc/x")).toBe("doc");
    expect(host("https://[::1]:8080/")).toBe("[::1]");
    // An IDN stays as written, as the Rust reader showed it.
    expect(site("https://www.bücher.de/x")).toBe("bücher.de");
    expect(site("mailto:a@b.example")).toBe("mailto:a@b.example");
    expect(readUrl("https://user:pass@host.example:8443/p")).toMatchObject({ host: "host.example", start: 8, hostStart: 18, hostEnd: 30, end: 35 });
  });

  test("what_the_text_reader_refused_stays_refused", () => {
    // Userinfo (an empty one the parser drops), an empty authority, a missing `//`, a `\` in the authority.
    for (const url of ["https://@youtube.com/", "https://:@youtube.com/", "https:///youtube.com/", "https:youtube.com/", "https://youtube.com\\@evil.example/"]) {
      expect(host(url), url).toBeUndefined();
      expect(embedProvider(url), url).toBeUndefined();
    }
    expect(target("https://\\@evil.example/")).toBe("https:");
    // Text the parser rewrites: tabs, surrounding spaces, percent-escapes, full-width forms, dot segments.
    for (const url of ["https://you\ttube.com/", " https://youtube.com/", "https://youtube.com /", "https://you%74ube.com/", "https://youtube\u3002com/", "https://ｙｏｕｔｕｂｅ.com/"]) {
      expect(embedProvider(url), url).toBeUndefined();
    }
    expect(embedProvider("https://docs.google.com/x/../document/d")).toBeUndefined();
    // release notes: the parser reads another path than the one written
    expect(embedProvider("https://docs.google.com/document/../spreadsheets/d")).toBeUndefined();
    // release notes: a port the parser refuses names no host
    expect(target("https://youtube.com:99999/")).toBe("https:");
  });
});
