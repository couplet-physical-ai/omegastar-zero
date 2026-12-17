// @vitest-environment jsdom
// A writer can be a person, an agent for a person, or (candidate A) an agent writing for no person: every Docs
// renderer says who in words, never an empty name, "undefined" or "Someone" when the agent is known.
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { versionAuthor } from "../pages/page/rail/words";
import { COLORS, present } from "../pages/page/presence";
import { writerLabel, WriterMark } from "./ui";

const ADA = { id: "p-ada", email: "ada@example.com", name: "Ada Lovelace", avatar_url: null };
const SCRIBE = { id: "0190a000-0000-7000-8000-00000000a9e1", name: "Scribe" };

describe("an agent writing for no person", () => {
  it("names: pages, versions and the shared helper", () => {
    expect(writerLabel(ADA, null)).toBe("Ada Lovelace");
    expect(writerLabel(ADA, SCRIBE)).toBe("Scribe for Ada Lovelace");
    expect(writerLabel(null, SCRIBE)).toBe("Scribe");
    expect(writerLabel(null, { name: " " })).toBe("An agent");
    expect(writerLabel(null, null)).toBe("Deleted user");
    expect(versionAuthor({ author: null, agent: SCRIBE })).toBe("Scribe");
    expect(versionAuthor({ author: ADA, agent: SCRIBE })).toBe("Scribe for Ada Lovelace");
  });

  it("its mark is the agent glyph (no initials of an empty name); a person keeps their avatar", () => {
    const { container, rerender } = render(<WriterMark person={null} agent={SCRIBE} />);
    expect(container.querySelector(".dx-avatar-agent")?.getAttribute("title")).toBe("Scribe");
    expect(container.textContent).toBe("");
    rerender(<WriterMark person={ADA} agent={SCRIBE} />);
    expect(container.querySelector(".dx-avatar-agent")).toBeNull();
    expect(container.textContent).toBe("AL");
  });

  it("presence: its awareness user is the agent; shown once, by the agent's name, never 'for Someone'", () => {
    const aw = new Awareness(new Y.Doc());
    const peer = new Awareness(new Y.Doc());
    peer.setLocalState({ user: { id: SCRIBE.id, name: "", color: "#888" }, agent: SCRIBE });
    aw.states.set(peer.clientID, peer.getLocalState()!);
    // No room-colour claim: the room rule's colour from this window's view (the first free), never its own "#888".
    expect(present(aw, ADA.id)).toEqual([{ key: SCRIBE.id, id: SCRIBE.id, name: "Scribe", email: "", color: COLORS[0], agent: "Scribe", solo: true, client: peer.clientID, mode: "editing" }]);
  });

});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
