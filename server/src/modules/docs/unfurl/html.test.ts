import { describe, expect, test } from "bun:test";

import { Head, type Icon, clip, head, headEnded, isControl } from "./html.ts";

/** Rust `clip` read whole: `split_whitespace().join(" ")`, control characters dropped, then the cut. */
function clipWhole(s: string, chars: number): string {
  // Unicode White_Space, as a plain class: a property class is slow on a page of text.
  const words = s.split(/[\t-\r \u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+/).filter((w) => w !== "");
  const line = Array.from(words.join(" ")).filter((c) => !isControl(c));
  if (line.length <= chars) return line.join("");
  return `${line.slice(0, Math.max(0, chars - 1)).join("")}…`;
}

const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);

describe("unfurl html", () => {
  test("heads give their open graph fields first", () => {
    const page = bytes(`<!doctype html><html><head>
            <title>Plain &amp; simple</title>
            <meta name="description" content="Meta description">
            <meta property="og:title" content='OG &quot;title&quot;'>
            <META PROPERTY=og:site_name CONTENT=Example>
            <meta property="og:type" content="article" />
            <link rel="Canonical" href="https://example.com/c">
            </head><body><meta property="og:description" content="late"></body>`);
    expect(head(page)).toEqual({
      ...Head.default(),
      title: 'OG "title"',
      description: "Meta description",
      site_name: "Example",
      og_type: "article",
      canonical: "https://example.com/c",
    });
    const plain = head(bytes("<html><head><title>\n  Plain &#x41;&#66; &bogus; &\n</title></head>"));
    expect(plain.title).toBe("Plain AB &bogus; &");
    expect(plain.description).toBeNull();
    const ogUrl = head(bytes(`<meta property="og:url" content="https://example.com/og"><link rel=canonical href=/x>`));
    expect(ogUrl.canonical).toBe("https://example.com/og");
    expect(head(bytes(`<meta property="og:title" content="  "><title>T</title>`)).title).toBe("T");
    expect(head(bytes("<title></title><meta disabled name=x>")).title).toBeNull();
    expect(head(bytes(`<meta name='description' content="x`)).description).toBeNull();
  });

  test("heads end at body or close", () => {
    expect(headEnded(bytes("<html><head></HEAD>"), 0)).toBe(true);
    expect(headEnded(bytes("xx<BODY>"), 0)).toBe(true);
    expect(headEnded(bytes("<body>"), 1)).toBe(false);
    expect(headEnded(bytes("<head><title>"), 0)).toBe(false);
    expect(headEnded(bytes(""), 5)).toBe(false);
  });

  test("text is decoded and clipped", () => {
    const title = (s: string): string | null => head(bytes(`<title>${s}</title>`)).title;
    // A numeric reference to a control or past U+10FFFF stays as written, and so does a reference without `;`.
    expect(title("a &lt;b&gt; &apos;c&apos; &nbsp;&#0;&#x110000;")).toBe("a <b> 'c' &#0;&#x110000;");
    expect(title("&amp;amp; &ampx")).toBe("&amp; &ampx");
    expect(head(bytes(`<meta name=description content="&amp;amp; &ampx">`)).description).toBe("&amp; &ampx");
    expect(clip("  a\n\tb  ", 10)).toBe("a b");
    expect(clip("abcdef", 4)).toBe("abc…");
    expect(clip("abcd", 4)).toBe("abcd");
    expect(clip("a\u{7}b", 4)).toBe("ab");
  });

  test("heads keep the first title and only canonical links", () => {
    expect(head(bytes("<title>One</title><title>Two</title>")).title).toBe("One");
    expect(head(bytes("<link rel=icon href=/i.png>")).canonical).toBeNull();
    expect(head(bytes("<link rel=canonical href=/a><link rel=canonical href=/b>")).canonical).toBe("/a");
    const ended = head(bytes("<title>T</title></head><meta name=description content=late>"));
    expect(ended.description).toBeNull();
    expect(head(bytes("<metacontent=x name=description>")).description).toBeNull();
  });

  // The Rust cases, read through the fields a head gives.
  test("attributes read every quoting", () => {
    const icons = head(bytes(`<link REL="icon" href='/2' sizes=3 d type = "5"/rel=6 href=7>`)).icons;
    expect(icons).toEqual([{ rel: ["icon"], href: "/2", sizes: "3", kind: "5" }]);
    expect(head(bytes(`<meta name="description"content=1>`)).description).toBe("1");
    expect(head(bytes("<meta name=description async/content=x>")).description).toBe("x");
    expect(head(bytes(`<meta name=description content="open`)).description).toBeNull();
    expect(head(bytes("<meta>"))).toEqual(Head.default());
  });

  test("heads give images sizes and icons", () => {
    const found = head(
      bytes(`<head><meta property="og:image" content="/a.png?x=1&amp;y=2">
<meta property="og:image:secure_url" content="https://cdn.example.com/a.png">
<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<link rel="icon" href="/f.png" sizes="32x32" type="IMAGE/PNG"><link rel="stylesheet" href="/s.css">
<link rel="apple-touch-icon-precomposed" href="/t.png"><link rel="shortcut icon" href="">
<link rel="icon"></head>`),
    );
    expect(found.image).toBe("https://cdn.example.com/a.png");
    expect([found.image_width, found.image_height]).toEqual(["1200", "630"]);
    const icons: Icon[] = [
      { rel: ["icon"], href: "/f.png", sizes: "32x32", kind: "image/png" },
      { rel: ["apple-touch-icon-precomposed"], href: "/t.png", sizes: "", kind: "" },
    ];
    expect(found.icons).toEqual(icons);
    const plain = head(bytes(`<head><meta name="twitter:image" content="/b.jpg"></head>`));
    expect(plain.image).toBe("/b.jpg");
    expect(head(bytes("<head></head>")).image).toBeNull();
  });

  // String semantics the head relies on. This is not a Rust test.
  // `&#+65;` parses as `u32` does, Rust looks for `;` in the first 12 bytes, and whitespace is Unicode White_Space:
  // U+0085 is a space and U+FEFF is not.
  test("rust string semantics hold", () => {
    const title = (s: string): string | null => head(bytes(`<title>${s}</title>`)).title;
    expect(title("&#+65;&#x+42;")).toBe("AB");
    expect(title("&#xD800;")).toBe("&#xD800;");
    expect(title("&#000000065;")).toBe("A");
    expect(title("&#0000000065;")).toBe("&#0000000065;");
    expect(title("a\u0085b")).toBe("a b");
    expect(clip("a\u0085b", 10)).toBe("a b");
    expect(clip("a\uFEFFb", 10)).toBe("a\uFEFFb");
    expect(head(new Uint8Array([0xef, 0xbb, 0xbf, ...bytes("<title>T</title>")])).title).toBe("T");
    expect(head(new Uint8Array([...bytes("<title>A"), 0xff, ...bytes("B</title>")])).title).toBe("A\uFFFDB");
  });

  // Not a Rust test: tags are read wherever they stand until `</head>` or `<body>`.
  test("the head runs to its close or the body", () => {
    // release notes: named references are decoded; `>` inside a quoted attribute is kept.
    expect(head(bytes("<title>Caf&eacute; &mdash; it&rsquo;s</title>")).title).toBe("Café — it’s");
    expect(head(bytes(`<meta property="og:title" content="a > b">`)).title).toBe("a > b");
    // Tags inside comments, scripts and templates are read.
    const hidden = head(
      bytes(
        `<head><!-- <title>Old</title> --><script>"<meta property=og:title content=s>"</script>` +
          "<template><meta name=description content=t></template><title>New</title></head>",
      ),
    );
    expect([hidden.title, hidden.description]).toEqual(["s", "t"]);
    // Body content without a `<body>` tag does not end the head.
    expect(head(bytes("<title>T</title><p>x</p><meta name=description content=late>")).description).toBe("late");
    // A quote that never closes leaves its tag at the first `>`.
    // Every later tag ends at its first `>` too.
    const open = head(bytes(`<meta content='x><title>T</title><meta name=description content="a > b">`));
    expect([open.title, open.description]).toEqual(["T", "a"]);
    const body = head(bytes("<head><title>T</title></head><body><title>B</title><meta property=og:title content=b>"));
    expect(body.title).toBe("T");
    const long = head(bytes(`<title>T</title><body>${"<div><meta name=description content=d>".repeat(50_000)}`));
    expect([long.title, long.description]).toEqual(["T", null]);
  });

  test("a page's whole text clips as the whole-string rule does, reading only up to the cut", () => {
    const cases = ["", "  a\n\tb  ", "abcdef", "a\u{7}b", "a \u{7} b", " \u{7} ", "\u{7}", "a\u0085b", "😀 😀😀 x", "a  b\u{2028}c"];
    for (const s of cases) {
      for (const n of [0, 1, 2, 3, 4, 5, 10]) {
        expect(clip(s, n)).toBe(clipWhole(s, n));
      }
    }
    const page = "Body text of the plan, with words.\n\u{7} ".repeat(110_000);
    expect(clip(page, 280)).toBe(clipWhole(page, 280));
    expect(clip(page, 280).length).toBe(280);
    expect(clip(page.slice(0, 200), 280)).toBe(clipWhole(page.slice(0, 200), 280));
  });
});
