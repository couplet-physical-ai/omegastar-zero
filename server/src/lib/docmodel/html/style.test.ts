import { describe, expect, test } from "bun:test";
import { parse } from "./style.ts";

describe("style", () => {
  test("reads_the_declarations_that_matter", () => {
    const s = parse(
      "font-weight:700;font-style:italic;text-decoration:underline line-through;white-space:pre-wrap",
    );
    expect([s.bold, s.italic, s.underline, s.strike, s.preserve]).toEqual([true, true, true, true, true]);
    expect(parse("font-weight: normal !important").bold).toBe(false);
    expect(parse("vertical-align:super").script).toBe("superscript");
    expect(parse("text-align:center").align).toBe("center");
    expect(parse("text-align: left").align).toBe("left");
    expect(parse("mso-list:l0 level2 lfo1").msoLevel).toBe(2);
    expect(parse("mso-list:Ignore").msoIgnore).toBe(true);
    expect(parse("width: 120.5px").width).toBe(120.5);
    expect(parse("color:red;;;:;x").bold).toBeUndefined();
  });

  test("rust number parsing rules", () => {
    expect(parse("font-weight: inf").bold).toBe(true);
    expect(parse("font-weight: nan").bold).toBe(false);
    expect(parse("font-weight: 0x700").bold).toBeUndefined();
    expect(parse("font-weight: ").bold).toBeUndefined();
    expect(parse("font-weight: .7e3").bold).toBe(true);
    expect(parse("width: infpx").width).toBeUndefined();
    expect(parse("width: 5.px").width).toBe(5);
    expect(parse("mso-list:l0 level+3").msoLevel).toBe(3);
    expect(parse("mso-list:l0 level-3 level4").msoLevel).toBeUndefined();
    expect(parse("mso-list:l0 level4294967296").msoLevel).toBeUndefined();
    expect(parse("font-weight: bold !important!important").bold).toBe(true);
  });

  test("reads at most 4096 bytes", () => {
    const pad = "x".repeat(4096 - ";font-weight:bold".length);
    expect(parse(pad + ";font-weight:bold").bold).toBe(true);
    expect(parse(pad + "é;font-weight:bold").bold).toBeUndefined();
  });
});
