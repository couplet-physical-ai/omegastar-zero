import { describe, expect, test } from "bun:test";

import { DocsEvent, Events } from "./events.ts";

const SPACE = "018f0000-0000-7000-8000-00000000000a";
const PAGE = "018f0000-0000-7000-8000-00000000000b";
const COMMENT = "018f0000-0000-7000-8000-00000000000c";
const THREAD = "018f0000-0000-7000-8000-00000000000d";
const PERSON = "018f0000-0000-7000-8000-00000000000e";

function wire(event: DocsEvent): string {
  return JSON.stringify(DocsEvent.toJson(event));
}

describe("events", () => {
  // serde: internally tagged by `type` (snake_case), fields in declaration order, `Option` fields as null,
  // `#[serde(skip)]` fields (`person_id`, `viewers`) never written.
  test("events serialize as serde writes them", () => {
    expect(
      wire({ type: "tree", space_id: SPACE, space_key: "ENG", page_id: null, op: "created", tree_rev: 3 }),
    ).toBe(`{"type":"tree","space_id":"${SPACE}","space_key":"ENG","page_id":null,"op":"created","tree_rev":3}`);
    expect(
      wire({ type: "tree", space_id: SPACE, space_key: "ENG", page_id: PAGE, op: "moved", tree_rev: 4 }),
    ).toBe(`{"type":"tree","space_id":"${SPACE}","space_key":"ENG","page_id":"${PAGE}","op":"moved","tree_rev":4}`);
    expect(wire({ type: "page", page_id: PAGE, space_id: SPACE, op: "meta", content_rev: null })).toBe(
      `{"type":"page","page_id":"${PAGE}","space_id":"${SPACE}","op":"meta","content_rev":null}`,
    );
    expect(wire({ type: "page", page_id: PAGE, space_id: SPACE, op: "content", content_rev: 7 })).toBe(
      `{"type":"page","page_id":"${PAGE}","space_id":"${SPACE}","op":"content","content_rev":7}`,
    );
    expect(
      wire({ type: "comment", page_id: PAGE, comment_id: COMMENT, thread_id: THREAD, op: "created" }),
    ).toBe(
      `{"type":"comment","page_id":"${PAGE}","comment_id":"${COMMENT}","thread_id":"${THREAD}","op":"created"}`,
    );
    expect(wire({ type: "notification", person_id: PERSON, notification_id: null, unread_count: 0 })).toBe(
      '{"type":"notification","notification_id":null,"unread_count":0}',
    );
    expect(wire({ type: "notification", person_id: PERSON, notification_id: COMMENT, unread_count: 2 })).toBe(
      `{"type":"notification","notification_id":"${COMMENT}","unread_count":2}`,
    );
    expect(wire({ type: "space", space_id: SPACE, space_key: "ENG", op: "updated" })).toBe(
      `{"type":"space","space_id":"${SPACE}","space_key":"ENG","op":"updated"}`,
    );
    expect(
      wire({ type: "purged", space_id: SPACE, space_key: "ENG", page_id: PAGE, tree_rev: 9, viewers: ["p:x"] }),
    ).toBe(`{"type":"purged","space_id":"${SPACE}","space_key":"ENG","page_id":"${PAGE}","tree_rev":9}`);
  });

  test("publishing with nobody listening is fine and subscribers see what follows", () => {
    const events = Events.default();
    const space: DocsEvent = { type: "space", space_id: SPACE, space_key: "ENG", op: "created" };
    events.publish(space);
    const rx = events.subscribe();
    expect(rx.tryRecv()).toEqual({ ok: false, error: "empty" });
    const page: DocsEvent = { type: "page", page_id: PAGE, space_id: SPACE, op: "meta", content_rev: null };
    events.publish(page);
    expect(rx.tryRecv()).toEqual({ ok: true, value: page });
    rx.close();
    events.publish(space);
  });
});
