import { describe, expect, test } from "bun:test";

import { uuidFromU128 } from "../../../../core/index.ts";
import type { DocsEvent } from "../../events.ts";
import { Item, rechecks, Target, Wire, wire } from "./filter.ts";

const PAGE = uuidFromU128(1n);
const SPACE = uuidFromU128(2n);
const ANA = uuidFromU128(3n);

function gone(viewers: string[]): Target {
  return { kind: "Gone", page: PAGE, space: SPACE, viewers };
}

/** `serde_json::to_value`: the JSON text the frame is sent as, read back. */
function toValue(w: Wire): unknown {
  return JSON.parse(JSON.stringify(w));
}

describe("filter", () => {
  test("audiences follow the event", () => {
    const tree = (op: string, page_id: string | null): DocsEvent => ({
      type: "tree",
      space_id: SPACE,
      space_key: "ENG",
      page_id,
      op,
      tree_rev: 3,
    });
    expect(wire(tree("created", PAGE))[0]).toEqual({ kind: "Names", page: PAGE, space: SPACE });
    expect(wire(tree("deleted", PAGE))[0]).toEqual(gone([]));
    expect(wire(tree("deleted", null))[0]).toEqual({ kind: "Names", page: null, space: SPACE });
    const page = (op: string): DocsEvent => ({
      type: "page",
      page_id: PAGE,
      space_id: SPACE,
      op,
      content_rev: 4,
    });
    expect(wire(page("updated"))[0]).toEqual({ kind: "PageNow", page: PAGE });
    expect(wire(page("deleted"))[0]).toEqual(gone([]));
    const comment: DocsEvent = {
      type: "comment",
      page_id: PAGE,
      comment_id: SPACE,
      thread_id: SPACE,
      op: "created",
    };
    expect(wire(comment)[0]).toEqual({ kind: "Names", page: PAGE, space: null });
    const note: DocsEvent = {
      type: "notification",
      person_id: ANA,
      notification_id: null,
      unread_count: 2,
    };
    const [target, sent] = wire(note);
    expect(target).toEqual({ kind: "Person", person: ANA });
    expect(toValue(sent)).toEqual({ type: "notification", notification_id: null, unread_count: 2 });
    expect(JSON.stringify(sent)).toBe('{"type":"notification","notification_id":null,"unread_count":2}');
    const space: DocsEvent = { type: "space", space_id: SPACE, space_key: "ENG", op: "updated" };
    expect(wire(space)[0]).toEqual({ kind: "Names", page: null, space: SPACE });
    const purged: DocsEvent = {
      type: "purged",
      space_id: SPACE,
      space_key: "ENG",
      page_id: PAGE,
      tree_rev: 9,
      viewers: ["person:x"],
    };
    const [purgedTarget, purgedSent] = wire(purged);
    expect(purgedTarget).toEqual(gone(["person:x"]));
    expect(purgedSent).toEqual({
      type: "tree",
      space_id: SPACE,
      space_key: "ENG",
      page_id: PAGE,
      op: "deleted",
      tree_rev: 9,
    });
    expect(JSON.stringify(purgedSent)).toBe(
      `{"type":"tree","space_id":"${SPACE}","space_key":"ENG","page_id":"${PAGE}","op":"deleted","tree_rev":9}`,
    );
  });

  test("page frames name the space they are in when sent", () => {
    const sent: Wire = { type: "page", page_id: PAGE, space_id: SPACE, op: "moved", content_rev: null };
    const moved = uuidFromU128(9n);
    const at = Wire.at(sent, moved);
    expect(at).toEqual({ type: "page", page_id: PAGE, space_id: moved, op: "moved", content_rev: null });
    expect(JSON.stringify(at)).toBe(
      `{"type":"page","page_id":"${PAGE}","space_id":"${moved}","op":"moved","content_rev":null}`,
    );
    expect(Wire.at(sent, null)).toEqual(sent);
    const space: Wire = { type: "space", space_id: SPACE, space_key: "ENG", op: "updated" };
    expect(Wire.at(space, moved)).toEqual(space);
  });

  test("access frames name one item and moves recheck their space", () => {
    const lost = toValue(Item.access(Item.page(PAGE), null));
    expect(lost).toEqual({ type: "access", page_id: PAGE, space_id: null, my_level: null });
    expect(JSON.stringify(Item.access(Item.page(PAGE), null))).toBe(
      `{"type":"access","page_id":"${PAGE}","space_id":null,"my_level":null}`,
    );
    const admin = toValue(Item.access(Item.space(SPACE), 4));
    expect(admin).toEqual({ type: "access", page_id: null, space_id: SPACE, my_level: "admin" });
    expect(Item.access(Item.space(SPACE), 0)).toEqual(Item.access(Item.space(SPACE), null));
    const tree = (op: string): DocsEvent => ({
      type: "tree",
      space_id: SPACE,
      space_key: "ENG",
      page_id: PAGE,
      op,
      tree_rev: 1,
    });
    expect(rechecks(tree("moved"))).toBe(SPACE);
    expect(rechecks(tree("access"))).toBe(SPACE);
    expect(rechecks(tree("renamed"))).toBeNull();
    const space = (op: string): DocsEvent => ({ type: "space", space_id: SPACE, space_key: "ENG", op });
    expect(rechecks(space("access"))).toBe(SPACE);
    expect(rechecks(space("updated"))).toBeNull();
    expect(Target.resolved({ kind: "PageNow", page: PAGE }, SPACE)).toEqual({
      kind: "Names",
      page: PAGE,
      space: SPACE,
    });
    expect(Target.resolved({ kind: "Person", person: ANA }, SPACE)).toEqual({ kind: "Person", person: ANA });
  });
});
