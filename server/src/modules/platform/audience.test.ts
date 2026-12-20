import { describe, expect, test } from "bun:test";

import {
  Actor,
  type AppState,
  deserializeJsonText,
  type Membership,
  NIL_UUID,
  OmzError,
  SerdeError,
  uuidFromU128,
} from "../../core/index.ts";
import { testState } from "../../core/testing.ts";
import {
  type Audience,
  AudienceSchema,
  audienceReaches,
  defaultAudience,
  listed,
  namesGroup,
  serializeAudience,
  viewerOf,
} from "./audience.ts";

async function reaches(s: AppState, audience: Audience, actor: Actor): Promise<boolean> {
  const viewer = await viewerOf(s, actor, [audience]);
  return audienceReaches(audience, viewer);
}

function people(emails: string[]): Audience {
  return { ...defaultAudience(), people: emails };
}

function groups(names: string[]): Audience {
  return { ...defaultAudience(), groups: names };
}

/** `serde_json::from_str::<Audience>(text)` through core's serde layer. */
function read(text: string): Audience {
  return deserializeJsonText(text, AudienceSchema);
}

describe("audience", () => {
  const OWNER = uuidFromU128(9n);
  const NIL = NIL_UUID;

  function user(email: string, roles: string[]): Actor {
    return Actor.user({ id: OWNER, email, roles });
  }

  function key(scopes: string[]): Actor {
    return Actor.apiKey({ key_id: NIL, owner: OWNER, scopes });
  }

  /** How many times the directory was asked. */
  let calls = 0;

  /** [`OWNER`] is ann@example.com in Platform and Engineering; nobody else is found. */
  function directory(_state: AppState, person: string): Promise<Membership> {
    calls += 1;
    if (person === OWNER) {
      return Promise.resolve({
        email: "ann@example.com",
        groups: ["/teams/Platform", "/departments/Engineering"],
      });
    }
    return Promise.reject(OmzError.notFound("user"));
  }

  function state(): AppState {
    calls = 0;
    const s = testState([]);
    s.setMembership(directory);
    return s;
  }

  test("audiences_reach_people_roles_or_everyone", async () => {
    const s = state();
    const list: Audience = {
      ...defaultAudience(),
      people: [" Bob@Example.com "],
      roles: ["Builders"],
      groups: ["ops"],
    };
    const everyone: Audience = { ...defaultAudience(), everyone: true };
    const cases: [Audience, Actor, boolean][] = [
      [list, user("bob@example.com", []), true],
      [list, user("cy@example.com", ["builders"]), true],
      [list, user("cy@example.com", ["admin"]), false],
      [list, key(["builders"]), true],
      [list, key(["ops"]), false],
      [everyone, user("cy@example.com", []), true],
      [everyone, key([]), true],
      [everyone, Actor.anonymous(), false],
      [everyone, Actor.setup(), false],
      [defaultAudience(), user("ann@example.com", ["admin"]), false],
    ];
    for (const [audience, actor, reached] of cases) {
      expect(await reaches(s, audience, actor), JSON.stringify([audience, actor])).toBe(reached);
    }
  });

  test("groups_match_by_name_or_path_for_users_and_their_keys", async () => {
    const s = state();
    const cases: [Audience, boolean][] = [
      [groups(["engineering"]), true],
      [groups([" /Teams/Platform "]), true],
      [groups(["teams/platform"]), true],
      [groups(["teams"]), false],
      [groups(["/departments"]), false],
      [groups(["mobile"]), false],
    ];
    for (const [audience, reached] of cases) {
      for (const actor of [user("ann@example.com", []), key([])]) {
        expect(await reaches(s, audience, actor), JSON.stringify([audience, actor])).toBe(reached);
      }
    }
    const stranger = Actor.user({ id: NIL, email: "cy@example.com", roles: [] });
    expect(await reaches(s, groups(["engineering"]), stranger)).toBe(false);
  });

  test("an_api_key_matches_the_email_of_its_owner", async () => {
    const s = state();
    expect(await reaches(s, people(["ANN@example.com"]), key([]))).toBe(true);
    expect(await reaches(s, people(["bob@example.com"]), key([]))).toBe(false);
    // A session matches on its own email.
    expect(await reaches(s, people(["ann@example.com"]), user("bob@example.com", []))).toBe(false);
    const unknownOwner = Actor.apiKey({ key_id: NIL, owner: NIL, scopes: [] });
    expect(await reaches(s, people([""]), unknownOwner)).toBe(false);
  });

  test("the_directory_is_asked_only_when_an_audience_needs_it", async () => {
    const empty = testState([]);
    const s = state();
    const ann = user("ann@example.com", []);
    const needsNothing = [people(["ann@example.com"]), defaultAudience()];
    for (const audience of needsNothing) {
      const withViewer = await viewerOf(s, ann, [audience]);
      expect(withViewer?.groups, JSON.stringify(audience)).toEqual([]);
    }
    expect(calls).toBe(0);
    const everyoneWithGroups: Audience = { ...groups(["ops"]), everyone: true };
    const skipped = await viewerOf(s, key([]), [everyoneWithGroups]);
    expect(skipped).not.toBeNull();
    expect(skipped?.email).toBeNull();
    expect(skipped?.groups).toEqual([]);
    expect(calls).toBe(0);
    const asked = await viewerOf(s, key([]), [people(["x@example.com"])]);
    expect(asked?.email).toBe("ann@example.com");
    expect(calls).toBe(1);
    const noneInstalled = await viewerOf(empty, key([]), [groups(["ops"])]);
    expect(noneInstalled).not.toBeNull();
    expect(noneInstalled?.email).toBeNull();
  });

  test("audiences parse and serialize like serde", () => {
    expect(read("{}")).toEqual(defaultAudience());
    expect(read('{"everyone":true,"extra":1}')).toEqual({ ...defaultAudience(), everyone: true });
    expect(() => read('{"people":null}')).toThrow(SerdeError);
    expect(() => read('{"everyone":null}')).toThrow(SerdeError);
    // A sequence reads the fields in order; `#[serde(default)]` fills the missing ones.
    expect(read("[]")).toEqual(defaultAudience());
    expect(read('[true,["a@example.com"]]')).toEqual({ ...defaultAudience(), everyone: true, people: ["a@example.com"] });
    const audience: Audience = { groups: ["g"], roles: ["r"], people: ["p"], everyone: false };
    expect(JSON.stringify(serializeAudience(audience))).toBe(
      '{"everyone":false,"people":["p"],"roles":["r"],"groups":["g"]}',
    );
  });

  test("names compare like the Rust helpers", () => {
    // JS `trim`: U+0085 is kept and U+FEFF is trimmed (Rust's `str::trim` did the opposite).
    expect(listed(["\u0085Ann@example.com"], "ann@EXAMPLE.com")).toBe(false);
    expect(listed(["\ufeffann@example.com"], "ann@example.com")).toBe(true);
    expect(listed(["ÄNN"], "änn")).toBe(false);
    expect(namesGroup("//teams/platform", "/teams/platform")).toBe(true);
    expect(namesGroup("platform", "platform")).toBe(true);
    expect(namesGroup("", "/teams/")).toBe(true);
  });
});
