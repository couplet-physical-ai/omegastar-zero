import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as json from "../../json.ts";
import { Doc, nodeFromJson } from "../../model.ts";
import type { HtmlOpts } from "../mod.ts";
import { escape, render, rustF64, u64Str, valueText } from "./mod.ts";
import { formatDate } from "./inline.ts";
import { formatBytes } from "./media.ts";

// Expected outputs below come from the Rust writer (`to_html`) on the same documents and options.

const MIXED = "{\"content\":[{\"attrs\":{\"blockId\":\"hhhhhhhh01\",\"indent\":0,\"level\":2,\"textAlign\":null},\"content\":[{\"text\":\"A <b> & 'c'\",\"type\":\"text\"}],\"type\":\"heading\"},{\"attrs\":{\"blockId\":\"pppppppp01\",\"indent\":2,\"textAlign\":\"center\"},\"content\":[{\"marks\":[{\"attrs\":{\"href\":\"/d/p\"},\"type\":\"link\"},{\"type\":\"bold\"}],\"text\":\"x\",\"type\":\"text\"},{\"marks\":[{\"type\":\"bold\"}],\"text\":\"y\",\"type\":\"text\"},{\"attrs\":{\"date\":\"2024-02-29\"},\"type\":\"date\"},{\"attrs\":{\"email\":null,\"id\":\"019a8f2e-7c1d-7a3b-9c2e-0123456789ab\",\"label\":null},\"type\":\"mention\"}],\"type\":\"paragraph\"},{\"attrs\":{\"blockId\":\"tttttttt01\",\"maxLevel\":3,\"minLevel\":1},\"type\":\"toc\"},{\"attrs\":{\"blockId\":\"cccccccc01\"},\"content\":[{\"attrs\":{\"width\":50.0},\"content\":[{\"attrs\":{\"blockId\":\"pppppppp02\",\"indent\":0,\"textAlign\":null},\"type\":\"paragraph\"}],\"type\":\"column\"},{\"attrs\":{\"width\":50},\"content\":[{\"attrs\":{\"blockId\":\"pppppppp03\",\"indent\":0,\"textAlign\":null},\"type\":\"paragraph\"}],\"type\":\"column\"}],\"type\":\"columns\"},{\"attrs\":{\"align\":\"center\",\"alt\":\"\",\"attachmentId\":null,\"blobId\":null,\"blockId\":\"iiiiiiii01\",\"caption\":null,\"naturalHeight\":32,\"naturalWidth\":64,\"src\":\"https://www.example.com/a.png\",\"width\":null},\"type\":\"image\"},{\"attrs\":{\"attachmentId\":\"019a8f2e-7c1d-7a3b-9c2e-0123456789ab\",\"blobId\":\"019a8f2e-7c1d-7a3b-9c2e-0123456789ab\",\"blockId\":\"ffffffff01\",\"mime\":\"application/pdf\",\"name\":\"r.pdf\",\"size\":123456},\"type\":\"file\"},{\"attrs\":{\"blockId\":\"eeeeeeee01\",\"title\":\"More\"},\"content\":[{\"attrs\":{\"blockId\":\"pppppppp04\",\"indent\":0,\"textAlign\":null},\"type\":\"paragraph\"}],\"type\":\"expand\"}],\"type\":\"doc\"}";
const MIXED_HTML = "<div class=\"os-doc os-doc--narrow\" data-static=\"true\"><div><div class=\"os-doc-body\"><h2 data-block-id=\"hhhhhhhh01\" id=\"h-hhhhhhhh01\">A &lt;b&gt; &amp; &#39;c&#39;</h2><p data-block-id=\"pppppppp01\" id=\"b-pppppppp01\" data-indent=\"2\" style=\"text-align:center\"><a href=\"https://omz.example.com/d/p\" target=\"_blank\" rel=\"noopener noreferrer nofollow\"><strong>x</strong></a><strong>y</strong><span class=\"node-date os-node\"><span class=\"os-date\"><time datetime=\"2024-02-29\">Feb 29, 2024</time></span></span><span class=\"node-mention os-node\"><span class=\"os-mention\" data-id=\"019a8f2e-7c1d-7a3b-9c2e-0123456789ab\">@someone</span></span><br class=\"ProseMirror-trailingBreak\"></p><div class=\"node-toc os-node\"><nav class=\"os-toc\" aria-label=\"Table of contents\" data-block-id=\"tttttttt01\" id=\"b-tttttttt01\"><ol><li style=\"padding-left:0px\"><a href=\"#h-hhhhhhhh01\">A &lt;b&gt; &amp; &#39;c&#39;</a></li></ol></nav></div><div data-block-id=\"cccccccc01\" id=\"b-cccccccc01\" data-type=\"columns\" class=\"os-columns\"><div data-type=\"column\" class=\"os-column\" data-width=\"50.0\" style=\"flex:50.0 1 0%\"><p data-block-id=\"pppppppp02\" id=\"b-pppppppp02\"><br class=\"ProseMirror-trailingBreak\"></p></div><div data-type=\"column\" class=\"os-column\" data-width=\"50\" style=\"flex:50 1 0%\"><p data-block-id=\"pppppppp03\" id=\"b-pppppppp03\"><br class=\"ProseMirror-trailingBreak\"></p></div></div><div class=\"node-image os-node\"><figure class=\"os-image\" data-align=\"center\" data-block-id=\"iiiiiiii01\" id=\"b-iiiiiiii01\" data-natural-width=\"64\" data-natural-height=\"32\"><div class=\"os-image-frame\" style=\"width:64px\"><div class=\"os-image-missing is-pending\" role=\"img\" aria-label=\"Image from example.com\" style=\"aspect-ratio:64 / 32\"><span class=\"os-image-host\">example.com</span><a href=\"https://www.example.com/a.png\" rel=\"noopener noreferrer nofollow\" target=\"_blank\">Open original</a></div></div></figure></div><div class=\"node-file os-node\"><div class=\"os-file\" data-block-id=\"ffffffff01\" id=\"b-ffffffff01\" data-attachment-id=\"019a8f2e-7c1d-7a3b-9c2e-0123456789ab\" data-blob-id=\"019a8f2e-7c1d-7a3b-9c2e-0123456789ab\" data-size=\"123456\" data-mime=\"application/pdf\"><span class=\"os-file-icon\" aria-hidden=\"true\"></span><span class=\"os-file-text\"><span class=\"os-file-name\">r.pdf</span><span class=\"os-file-meta\">PDF · 121 KB</span></span><a class=\"os-file-action\" href=\"/api/v1/docs/attachments/019a8f2e-7c1d-7a3b-9c2e-0123456789ab/content\" download=\"r.pdf\" aria-label=\"Download r.pdf\"></a></div></div><div class=\"node-expand os-node\"><div class=\"os-expand\" data-block-id=\"eeeeeeee01\" id=\"b-eeeeeeee01\"><div class=\"os-expand-head\"><button type=\"button\" class=\"os-expand-toggle\" aria-expanded=\"false\" aria-label=\"Expand\"></button><span class=\"os-expand-title\">More</span></div><div class=\"os-expand-body\" style=\"display:none\"><div><p data-block-id=\"pppppppp04\" id=\"b-pppppppp04\"><br class=\"ProseMirror-trailingBreak\"></p></div></div></div></div></div></div></div>";
const EXPAND = "{\"content\":[{\"attrs\":{\"blockId\":\"eeeeeeee01\",\"title\":\"More\"},\"content\":[{\"attrs\":{\"blockId\":\"pppppppp04\",\"indent\":0,\"textAlign\":null},\"type\":\"paragraph\"}],\"type\":\"expand\"}],\"type\":\"doc\"}";
/** sha256 of the Rust standalone page (9553 bytes, the whole print stylesheet inside). */
const EXPAND_SHA = "708f13fcc3d01358c3c23e218d14d402c3b4eae62c6a25166dfb2b0601ba2d3e";
const EXPAND_TAIL = "</style></head><body><div class=\"os-doc os-doc--wide\" data-static=\"true\"><div><div class=\"os-doc-body\"><div class=\"node-expand os-node\"><div class=\"os-expand is-open\" data-block-id=\"eeeeeeee01\"><div class=\"os-expand-head\"><button type=\"button\" class=\"os-expand-toggle\" aria-expanded=\"true\" aria-label=\"Collapse\"></button><span class=\"os-expand-title\">More</span></div><div class=\"os-expand-body\"><div><p data-block-id=\"pppppppp04\"><br class=\"ProseMirror-trailingBreak\"></p></div></div></div></div></div></div></div></body></html>\n";
const EXPAND_HEAD = "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><meta name=\"referrer\" content=\"no-referrer\"><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; img-src 'self' https: http:; style-src 'unsafe-inline'\"><title>T &amp; &lt;t&gt;</title><style>";

function doc(text: string): Doc {
  return new Doc(nodeFromJson(json.parse(text)));
}

const hooks: Partial<HtmlOpts> = {
  pageTitle: (id) => (id.startsWith("0") ? `Title <${id}> & 'x'` : undefined),
  imageProxy: (u) => (u.includes("proxy") ? `/img?u=${u}` : undefined),
  entityUrl: (k, i) => (k === "ticket" ? `https://t.example/${i}` : undefined),
};

describe("html write", () => {
  test("escape", () => {
    const out: string[] = [];
    escape(out, `a&b<c>d"e'f`);
    escape(out, "plain");
    expect(out.join("")).toBe("a&amp;b&lt;c&gt;d&quot;e&#39;fplain");
  });

  test("numbers as Rust prints them", () => {
    expect(rustF64(5)).toBe("5");
    expect(rustF64(-0)).toBe("-0");
    expect(rustF64(1e300)).toBe("1" + "0".repeat(300));
    expect(rustF64(1e-7)).toBe("0.0000001");
    expect(rustF64(1023.5)).toBe("1023.5");
    expect(u64Str(2 ** 60)).toBe("1152921504606846976");
    expect(valueText([1, "a", new json.JsonFloat(2)])).toBe("1,a,2.0");
    expect(valueText({ b: 1, a: [true, null] })).toBe('{"a":[true,null],"b":1}');
  });

  test("formatBytes and formatDate", () => {
    expect(formatBytes(1000)).toBe("1000 B");
    expect(formatBytes(1023.5)).toBe("1023.5 B");
    expect(formatBytes(123456)).toBe("121 KB");
    expect(formatBytes(1048575)).toBe("1024 KB");
    expect(formatBytes(10239)).toBe("10.0 KB");
    expect(formatBytes(5e15)).toBe("4547 TB");
    expect(formatBytes(Infinity)).toBe("");
    expect(formatDate("2024-02-29")).toBe("Feb 29, 2024");
    expect(formatDate("2023-02-29")).toBe("2023-02-29");
    expect(formatDate("0000-02-29")).toBe("Feb 29, 0");
    expect(formatDate("2026-01-05")).toBe("Jan 5, 2026");
    expect(formatDate("")).toBe("No date");
    expect(formatDate("２０２６-01-05")).toBe("２０２６-01-05");
  });

  test("a mixed document matches the Rust writer", () => {
    const opts: HtmlOpts = { anchors: true, standalone: false, width: "narrow", baseUrl: "https://omz.example.com/", ...hooks };
    expect(render(doc(MIXED), opts)).toBe(MIXED_HTML);
  });

  test("the standalone page matches the Rust writer", () => {
    const html = render(doc(EXPAND), { anchors: false, standalone: true, width: "wide", title: "T & <t>" });
    expect(html.startsWith(EXPAND_HEAD)).toBe(true);
    expect(html.endsWith(EXPAND_TAIL)).toBe(true);
    expect(createHash("sha256").update(html).digest("hex")).toBe(EXPAND_SHA);
  });
});
