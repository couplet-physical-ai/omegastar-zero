import { describe, expect, test } from "bun:test";

import { engineUsers, parseUuid, span, spanAt, toEngine, toOmz } from "./spans.ts";

const ADA = "00000000-0000-0000-0000-000000000ada";
const BOB = "00000000-0000-0000-0000-000000000b0b";

function userOf(person: string): string | null {
  return person === ADA ? "kAda" : null;
}

function personOf(user: string): string | null {
  return user === "kAda" ? ADA : null;
}

describe("spans", () => {
  test("spans read their user and label", () => {
    const text = '<span class="m" data-type="kaneo-mention" data-id="k&amp;1">@A &lt;b&gt;</span>!';
    const found = spanAt(text);
    expect(found).not.toBeNull();
    expect(found?.user).toBe("k&1");
    expect(found?.label).toBe("A <b>");
    expect(text.slice(found?.len)).toBe("!");
    const bare = '<span data-type="kaneo-mention" data-id="k">plain</span>';
    expect(spanAt(bare)?.label).toBe("plain");
    for (const bad of [
      '<span data-type="other" data-id="k">@A</span>',
      '<span data-type="kaneo-mention">@A</span>',
      '<span data-type="kaneo-mention" data-id="k">@A',
      '<span data-type="kaneo-mention" data-id="k>@A</span>',
      "<b>@A</b>",
    ]) {
      expect(spanAt(bad)).toBeNull();
    }
    expect(span('A "<&>', 'k"1')).toBe(
      '<span data-type="kaneo-mention" data-id="k&quot;1">@A &quot;&lt;&amp;&gt;</span>',
    );
  });

  test("text round trips through the engine", () => {
    const text = `Hi @[Ada \\] L](person:${ADA}) and @[Bob](person:${BOB}), @[Ada](doc:${ADA}) a@b [x] <i>ü</i>`;
    const stored = toEngine(text, userOf);
    expect(stored).toBe(
      `Hi <span data-type="kaneo-mention" data-id="kAda">@Ada ] L</span> and @[Bob](person:${BOB}), @[Ada](doc:${ADA}) a@b [x] <i>ü</i>`,
    );
    expect(toOmz(stored, personOf)).toBe(text);
    const exported = `[@Ada](person:${ADA})!`;
    expect(toOmz(toEngine(exported, userOf), personOf)).toBe(`@[Ada](person:${ADA})!`);
    const foreign = '<span data-type="kaneo-mention" data-id="kZed">@Zed</span>?';
    expect(toOmz(foreign, personOf)).toBe("@Zed?");
    expect(toOmz("ünïcode <", personOf)).toBe("ünïcode <");
    expect(toEngine("@[Ada](person:nope) ü", userOf)).toBe("@[Ada](person:nope) ü");
  });

  test("engine users come once in order", () => {
    const text = `${span("Bob", "kBob")} <span>x</span> ${span("Ada", "kAda")} ${span("Bob again", "kBob")}`;
    expect(engineUsers(text)).toEqual(["kBob", "kAda"]);
    expect(engineUsers("no mentions <span")).toHaveLength(0);
  });

  // Not a Rust case: the uuid crate's forms, which person mentions are read with.
  test("uuids parse in every form the uuid crate reads", () => {
    const id = "0193a8c4-7b1e-7c4a-9d2f-5be0c1a2f3d4";
    for (const form of [id, id.toUpperCase(), id.replaceAll("-", ""), `{${id}}`, `urn:uuid:${id}`]) {
      expect(parseUuid(form)).toBe(id);
    }
    for (const bad of ["", "nope", `${id}0`, id.replace("-", "x"), "0193a8c4-7b1e-7c4a-9d2f-5be0c1a2f3dg"]) {
      expect(parseUuid(bad)).toBeNull();
    }
  });

  // Not a Rust case: mentions after non-ASCII text keep the text around them.
  test("non ascii text before a mention is kept", () => {
    const text = `é ü @[Ada](person:${ADA}) ñ`;
    expect(toEngine(text, userOf)).toBe(`é ü ${span("Ada", "kAda")} ñ`);
    expect(toOmz(toEngine(text, userOf), personOf)).toBe(text);
  });
});
