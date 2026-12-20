import { describe, expect, it } from "vitest";

import { dayLabel, framedJoin, gateOf, groupRooms, linkedJoin, mayChange, newRoom, roomMeta, shownLink, type Room } from "./state";

const room = (over: Partial<Room>): Room => ({
  id: over.slug ?? "r",
  slug: "r",
  title: "Room",
  created_by: "ada",
  guests_allowed: true,
  starts_at: null,
  ends_at: null,
  created_at: "2030-01-07T08:00:00Z",
  updated_at: "2030-01-07T08:00:00Z",
  link: "https://work.example.com/meet/r",
  participants: null,
  status: "open",
  ...over,
});

const now = new Date(2030, 0, 7, 12, 0);
const slugs = (list: Room[]) => list.map((entry) => entry.slug);

describe("meetings page", () => {
  it("asks for a domain before anything else, then says when an admin turned meetings off", () => {
    expect(gateOf({ enabled: false, domain: null })).toBe("no_domain");
    expect(gateOf({ enabled: false, domain: "work.example.com" })).toBe("off");
    expect(gateOf({ enabled: true, domain: "work.example.com" })).toBe("rooms");
  });

  it("groups rooms by where they stand, in the order people look for them", () => {
    const groups = groupRooms([
      room({ slug: "quiet", status: "live", participants: 1 }),
      room({ slug: "busy", status: "live", participants: 6 }),
      room({ slug: "later", status: "scheduled", starts_at: "2030-01-07T16:00:00Z" }),
      room({ slug: "soon", status: "scheduled", starts_at: "2030-01-07T13:00:00Z" }),
      room({ slug: "old", status: "open", created_at: "2030-01-01T08:00:00Z" }),
      room({ slug: "new", status: "open", created_at: "2030-01-06T08:00:00Z" }),
      room({ slug: "monday", status: "ended", ends_at: "2030-01-06T10:00:00Z" }),
      room({ slug: "friday", status: "ended", ends_at: "2030-01-04T10:00:00Z" }),
    ]);
    expect(slugs(groups.live)).toEqual(["busy", "quiet"]);
    expect(slugs(groups.upcoming)).toEqual(["soon", "later"]);
    expect(slugs(groups.open)).toEqual(["new", "old"]);
    expect(slugs(groups.ended)).toEqual(["monday", "friday"]);
  });

  it("joins only valid room names from a link", () => {
    expect(linkedJoin("?join=weekly-ops")).toBe("weekly-ops");
    expect(linkedJoin("?join=123456789012345")).toBe("123456789012345");
    expect(linkedJoin("?join=Weekly%20Ops")).toBeNull();
    expect(linkedJoin("?join=..%2Fadmin")).toBeNull();
    expect(linkedJoin("?section=x")).toBeNull();
    expect(linkedJoin(`?join=${"a".repeat(65)}`)).toBeNull();
  });

  it("names days relative to today", () => {
    expect(dayLabel(new Date(2030, 0, 7, 18, 0), now)).toBe("Today");
    expect(dayLabel(new Date(2030, 0, 8, 0, 30), now)).toBe("Tomorrow");
    expect(dayLabel(new Date(2030, 0, 6, 23, 0), now)).toBe("Yesterday");
    expect(dayLabel(new Date(2030, 0, 10, 9, 0), now, "en-US")).toBe("Thu, Jan 10");
  });

  it("describes each room in one line", () => {
    expect(roomMeta(room({ status: "live", participants: 4 }), "Ada Lovelace", now)).toBe("Started by Ada Lovelace · 4 in the call");
    expect(roomMeta(room({ status: "live" }), undefined, now)).toBe("Started · 0 in the call");
    const at = new Date(2030, 0, 7, 14, 0);
    expect(roomMeta(room({ status: "scheduled", starts_at: at.toISOString() }), "Ada", now, "en-GB")).toBe("Today 14:00");
    expect(roomMeta(room({ status: "scheduled", starts_at: at.toISOString(), guests_allowed: false }), "Ada", now, "en-GB")).toBe(
      "Today 14:00 · members only",
    );
    // the hour has no leading zero, as in Chat and the rest of the app
    expect(roomMeta(room({ status: "scheduled", starts_at: new Date(2030, 0, 7, 9, 5).toISOString() }), "Ada", now, "en-US")).toMatch(/^Today 9:05\sAM$/u);
    expect(roomMeta(room({ status: "ended", ends_at: new Date(2030, 0, 6, 10).toISOString() }), "Ada", now)).toBe("Ended yesterday");
    expect(roomMeta(room({ status: "ended" }), "Ada", now)).toBe("Ended");
    expect(roomMeta(room({ status: "ended", ends_at: new Date(2030, 0, 4, 10).toISOString() }), "Ada", now, "en-US")).toBe("Ended Fri, Jan 4");
    expect(roomMeta(room({}), "Ada", now)).toBe("Made by Ada");
    expect(roomMeta(room({ guests_allowed: false }), undefined, now)).toBe("Made · members only");
  });

  it("shows links without their token", () => {
    expect(shownLink("https://meet.work.example.com/weekly-ops?jwt=abc.def.ghi")).toBe("meet.work.example.com/weekly-ops");
    expect(shownLink("not a url")).toBe("not a url");
  });

  it("makes a room now, or at a time when one is picked", () => {
    expect(newRoom("  Standup ", true, "")).toEqual({ title: "Standup", guests_allowed: true });
    expect(newRoom("Review", false, "nonsense")).toEqual({ title: "Review", guests_allowed: false });
    const made = newRoom("Review", true, "2030-01-07T14:00");
    expect(made.starts_at).toBe(new Date(2030, 0, 7, 14, 0).toISOString());
  });

  it("lets the maker and admins change a room", () => {
    const me = { id: "ada", permissions: ["meet:read", "meet:write"], roles: ["member"] };
    expect(mayChange({ created_by: "ada" }, me)).toBe(true);
    expect(mayChange({ created_by: "bob" }, me)).toBe(false);
    expect(mayChange({ created_by: "bob" }, { ...me, roles: ["admin"] })).toBe(true);
    expect(mayChange({ created_by: "bob" }, { ...me, permissions: ["meet:admin"] })).toBe(true);
  });
});

describe("framedJoin", () => {
  it("turns off Jitsi's open-in-the-app page in the call frame and keeps the link", () => {
    const link = "https://meet.example.com/weekly-ops?jwt=a.b.c";
    expect(framedJoin(link)).toBe(`${link}#config.disableDeepLinking=true`);
    expect(framedJoin(`${link}#config.startWithAudioMuted=true`)).toBe(
      `${link}#config.startWithAudioMuted=true&config.disableDeepLinking=true`,
    );
    expect(framedJoin(`${link}#config.disableDeepLinking=false`)).toBe(`${link}#config.disableDeepLinking=true`);
  });
});
