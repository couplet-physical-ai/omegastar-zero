// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";

import { avatarUrl, emojiFromClass, htmlToText, rewriteUrl, sanitizeHtml } from "./sanitize";

const realm = "https://chat.example.test";
const url = (path: string) => `app://host${path}`;

describe("rewriteUrl", () => {
  it.each([
    ["/user_uploads/2/ab/x.png", "/chat/user_uploads/2/ab/x.png"],
    ["/user_avatars/2/c.png?version=3", "/chat/user_avatars/2/c.png?version=3"],
    [`${realm}/user_uploads/2/ab/x.png`, "/chat/user_uploads/2/ab/x.png"],
    ["https://example.com/a?b=1", "https://example.com/a?b=1"],
    ["mailto:someone@example.com", "mailto:someone@example.com"],
    ["/#narrow/channel/5-design", "#narrow/channel/5-design"],
    ["#narrow/dm/8", "#narrow/dm/8"],
  ])("rewrites %s", (raw, expected) => {
    expect(rewriteUrl(raw, { realmOrigin: realm })).toBe(expected);
  });

  it.each(["javascript:alert(1)", " JAVASCRIPT:alert(1)", "data:text/html,x", "//evil.test/x", "/static/images/x.svg", "", "vbscript:x"])(
    "drops %s",
    (raw) => {
      expect(rewriteUrl(raw, { realmOrigin: realm })).toBeNull();
    },
  );

  it("passes proxied paths through the client url mapper only", () => {
    expect(rewriteUrl("/user_uploads/1/a.txt", { url })).toBe("app://host/chat/user_uploads/1/a.txt");
    expect(rewriteUrl("https://example.com/", { url })).toBe("https://example.com/");
  });

  it("does not treat other origins as the realm", () => {
    expect(rewriteUrl("https://other.test/user_uploads/1/a.png", { realmOrigin: realm })).toBe(
      "https://other.test/user_uploads/1/a.png",
    );
  });
});

describe("emojiFromClass", () => {
  it("decodes single and joined code points", () => {
    expect(emojiFromClass("emoji emoji-1f44d")).toBe("👍");
    expect(emojiFromClass("emoji emoji-1f468-200d-1f4bb")).toBe("👨‍💻");
  });
  it("returns null without an emoji class", () => {
    expect(emojiFromClass("emoji")).toBeNull();
    expect(emojiFromClass("notemoji-1f44d")).toBeNull();
  });
});

describe("sanitizeHtml", () => {
  it("keeps formatting and mentions", () => {
    const html = sanitizeHtml('<p><strong>hi</strong> <span class="user-mention" data-user-id="11">@Lin</span> <code>x</code></p>');
    expect(html).toBe('<p><strong>hi</strong> <span class="user-mention" data-user-id="11">@Lin</span> <code>x</code></p>');
  });

  it("drops scripts, event handlers and unsafe links", () => {
    const html = sanitizeHtml(
      '<p onclick="x()">a<script>alert(1)</script><a href="javascript:alert(1)">b</a><img src="x" onerror="y()"></p><style>p{}</style>',
    );
    expect(html).toBe("<p>a<a>b</a></p>");
  });

  it("unwraps unknown tags but keeps their text", () => {
    expect(sanitizeHtml("<p><marquee>moving</marquee></p>")).toBe("<p>moving</p>");
  });

  it("rewrites upload links and inline image previews to the proxy", () => {
    const html = sanitizeHtml(
      '<div class="message_inline_image"><a href="/user_uploads/2/x/t.png" title="t.png"><img data-original-dimensions="320x200" src="/user_uploads/thumbnail/2/x/t.png/840x560.webp"></a></div>',
    );
    expect(html).toBe(
      '<div class="message_inline_image"><a title="t.png" href="/chat/user_uploads/2/x/t.png" data-authed="" target="_blank" rel="noopener noreferrer"><img data-src="/chat/user_uploads/thumbnail/2/x/t.png/840x560.webp" loading="lazy"></a></div>',
    );
  });

  it("falls back to the linked upload when the preview is a placeholder", () => {
    const html = sanitizeHtml('<a href="/user_uploads/2/x/t.png"><img src="/static/images/loading.svg"></a>');
    expect(html).toContain('<img data-src="/chat/user_uploads/2/x/t.png" loading="lazy">');
  });

  it("drops images with no safe source", () => {
    expect(sanitizeHtml('<p><img src="javascript:x"></p>')).toBe("<p></p>");
  });

  it("turns emoji spans into characters", () => {
    const html = sanitizeHtml('<span aria-label="smile" class="emoji emoji-1f604" role="img" title="smile">:smile:</span>');
    expect(html).toBe('<span class="emoji emoji-1f604" title="smile" aria-label="smile" role="img">😄</span>');
  });

  it("keeps internal channel links without a new tab and filters classes", () => {
    const html = sanitizeHtml('<a class="stream-topic evil-class" data-stream-id="5" href="/#narrow/channel/5-design/topic/icons">#design &gt; icons</a>');
    expect(html).toBe('<a class="stream-topic" href="#narrow/channel/5-design/topic/icons" data-stream-id="5">#design &gt; icons</a>');
  });

  it("drops non-numeric stream ids", () => {
    expect(sanitizeHtml('<a data-stream-id="x" href="https://e.test">l</a>')).not.toContain("data-stream-id");
  });

  it("adds new-tab attributes to external links", () => {
    expect(sanitizeHtml('<a href="https://example.com">l</a>')).toBe(
      '<a href="https://example.com" target="_blank" rel="noopener noreferrer">l</a>',
    );
  });
});

describe("avatarUrl", () => {
  it("proxies chat avatars and ignores external services", () => {
    expect(avatarUrl("/user_avatars/2/a.png?version=2")).toBe("/chat/user_avatars/2/a.png?version=2");
    expect(avatarUrl(`${realm}/user_avatars/2/a.png`, { realmOrigin: realm })).toBe("/chat/user_avatars/2/a.png");
    expect(avatarUrl("https://secure.gravatar.com/avatar/x?d=identicon")).toBeNull();
    expect(avatarUrl("/user_uploads/2/a.png")).toBeNull();
    expect(avatarUrl(null)).toBeNull();
    expect(avatarUrl("/user_avatars/1/a.png", { url: (p) => `x:${p}` })).toBe("x:/chat/user_avatars/1/a.png");
  });
});

describe("external images", () => {
  it("keep a direct src", () => {
    expect(sanitizeHtml('<img src="https://example.com/a.png">')).toBe('<img src="https://example.com/a.png" loading="lazy">');
  });
});

describe("htmlToText", () => {
  it("flattens rendered descriptions", () => {
    expect(htmlToText('<p>Experiment  here. <span class="emoji emoji-1f9ea" title="test tube">:test_tube:</span></p><script>x</script>')).toBe(
      "Experiment here. 🧪",
    );
  });
});
