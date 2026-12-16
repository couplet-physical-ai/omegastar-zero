// @vitest-environment jsdom
import "../../../testing/setup";
import { describe, expect, it } from "vitest";
import { DATE_RE, findInlineMath, looksLikeMath, SHORTCODE_RE } from "./rules";
import { addDays, addMonths, monthGrid, moveDay, startOfWeek } from "./dates";
import { buildEmojiData, scoreEmoji, searchEmoji } from "./emojiDb";

describe("$…$ inline math rule", () => {
  it.each([
    ["see $x^2$", "x^2"],
    ["$\\frac{a}{b}$", "\\frac{a}{b}"],
    ["(where $a + b = c$", "a + b = c"],
    ["$2x + 3$", "2x + 3"],
  ])("converts %s", (text, latex) => {
    expect(findInlineMath(text)?.data).toEqual({ latex });
  });

  it.each([
    "costs $5 and $",
    "between $5-$",
    "$5$",
    "$1,200.50$",
    "price $5 and$",
    "US$x$",
    "$ x$",
    "$x $",
    "$$x$",
    "\\$x$",
    "a$x$",
    "$$",
    "pricing is $5/$",
    "from $5+$",
    "$5…$",
  ])("leaves %s alone", (text) => {
    expect(findInlineMath(text)).toBeNull();
  });

  it("matches only the formula, not the character before it", () => {
    const m = findInlineMath("so $y$")!;
    expect("so $y$".slice(m.index)).toBe("$y$");
    expect(m.text).toBe("$y$");
  });

  it("knows money from math", () => {
    expect(looksLikeMath("5")).toBe(false);
    expect(looksLikeMath("10k")).toBe(false);
    expect(looksLikeMath("x")).toBe(true);
  });
});

describe("// date and :shortcode: rules", () => {
  it("fires at the start of a word only", () => {
    expect(DATE_RE.test("due //")).toBe(true);
    expect(DATE_RE.test("//")).toBe(true);
    expect(DATE_RE.test("https://")).toBe(false);
    expect(DATE_RE.test("a//")).toBe(false);
  });

  it("matches closed shortcodes after a space", () => {
    expect(SHORTCODE_RE.exec("ship it :rocket:")?.[2]).toBe("rocket");
    expect(SHORTCODE_RE.exec("12:30:")).toBeNull();
    expect(SHORTCODE_RE.exec(":)")).toBeNull();
  });
});

describe("calendar maths", () => {
  it("clamps month moves to the month's last day", () => {
    expect(addMonths("2026-01-31", 1)).toBe("2026-02-28");
    expect(addMonths("2024-01-31", 1)).toBe("2024-02-29");
    expect(addMonths("2026-11-13", -12)).toBe("2025-11-13");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  });

  it("lays out six weeks from the locale's first weekday", () => {
    const sun = monthGrid("2026-11-13", 0);
    expect(sun).toHaveLength(42);
    expect(sun[0]).toBe("2026-11-01");
    expect(monthGrid("2026-11-13", 1)[0]).toBe("2026-10-26");
    expect(startOfWeek("2026-11-13", 1)).toBe("2026-11-09");
  });

  it("maps calendar keys to days", () => {
    expect(moveDay("ArrowRight", "2026-11-30", false, 0)).toBe("2026-12-01");
    expect(moveDay("ArrowUp", "2026-11-13", false, 0)).toBe("2026-11-06");
    expect(moveDay("PageDown", "2026-11-13", false, 0)).toBe("2026-12-13");
    expect(moveDay("PageDown", "2026-11-13", true, 0)).toBe("2027-11-13");
    expect(moveDay("End", "2026-11-13", false, 0)).toBe("2026-11-14");
    expect(moveDay("ArrowLeft", "2026-11-13", true, 0)).toBeNull();
    expect(moveDay("Home", "2026-11-13", false, 0, false)).toBeNull();
    expect(moveDay("a", "2026-11-13", false, 0)).toBeNull();
  });
});

describe("emoji search", () => {
  const data = buildEmojiData(
    [
      { hexcode: "1F604", label: "grinning face with smiling eyes", unicode: "😄", group: 0, order: 2, tags: ["happy"] },
      { hexcode: "1F642", label: "slightly smiling face", unicode: "🙂", group: 0, order: 9, tags: ["smile"] },
      { hexcode: "1F680", label: "rocket", unicode: "🚀", group: 5, order: 900, tags: ["space"] },
      { hexcode: "1F3FB", label: "light skin tone", unicode: "🏻", group: 2, order: 1 },
    ],
    { "1F604": "smile", "1F642": "slightly_smiling_face", "1F680": "rocket" },
    [{ message: "smileys & emotion", order: 0 }, { message: "components", order: 2 }, { message: "travel & places", order: 5 }],
  );

  it("drops skin-tone components and keeps the groups in use", () => {
    expect(data.list.map((e) => e.name)).toEqual(["smile", "slightly_smiling_face", "rocket"]);
    expect(data.groups.map((g) => g.label)).toEqual(["Smileys & emotion", "Travel & places"]);
  });

  it("ranks shortcode prefixes above names and keywords", () => {
    expect(searchEmoji(data, "smi", 5).map((e) => e.char)).toEqual(["😄", "🙂"]);
    expect(searchEmoji(data, ":rocket:", 5)[0]!.char).toBe("🚀");
    expect(scoreEmoji(data.list[2]!, "spa")).toBeGreaterThan(0);
    expect(searchEmoji(data, "zzz", 5)).toEqual([]);
  });
});
