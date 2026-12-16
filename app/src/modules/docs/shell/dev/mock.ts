// The in-memory Docs server a QA build (`vite build --mode docs-mock`) talks to: spaces, a page tree, comments,
// history, trash and templates, seeded once. Production builds never import this file.

import * as Y from "yjs";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import { FakeDocsServer, GRACE_ID } from "../../data/fake";
import { setDocsTransport } from "../../data/store";
import { pmSchema } from "../../schema/pm";
import { installSpacesRoutes } from "../sidebar/fakeSpaces";
import { installShareRoutes } from "../share/fakeShare";
import { installViewRoutes, addTemplate } from "../../pages/home/fakeViews";
import { installPageRoutes } from "../../pages/page/rail/fakePage";
import { installCommentRoutes, seedComment } from "../../pages/page/comments/fakeComments";

type Node = { type: string; attrs?: Record<string, unknown>; content?: Node[]; text?: string; marks?: unknown[] };

let block = 0;
const id = () => `qa${(++block).toString(36).padStart(8, "0")}`;
const text = (t: string): Node => ({ type: "text", text: t });
const h = (level: number, t: string): Node => ({ type: "heading", attrs: { level, blockId: id() }, content: [text(t)] });
const para = (...parts: (string | Node)[]): Node => ({ type: "paragraph", attrs: { blockId: id() }, content: parts.map((x) => (typeof x === "string" ? text(x) : x)) });
const mention = (who: string, label: string): Node => ({ type: "mention", attrs: { id: who, email: null, label } });
const bullets = (...items: string[]): Node => ({
  type: "bulletList",
  attrs: { blockId: id() },
  content: items.map((t) => ({ type: "listItem", attrs: { blockId: id() }, content: [para(t)] })),
});
const doc = (...content: Node[]): Node => ({ type: "doc", content });

let seeded = 0;
function setBody(s: FakeDocsServer, pageId: string, json: Node) {
  const page = s.stored(pageId);
  page.content = json;
  const y = new Y.Doc();
  // The same client id and content every load, so the browser's offline copy merges into it instead of doubling it.
  y.clientID = 4100 + seeded++;
  y.transact(() => prosemirrorJSONToYXmlFragment(pmSchema(), json, y.getXmlFragment("default")));
  page.doc = y;
}

export function installMock(): void {
  const s = new FakeDocsServer();
  s.latency = 60;
  installSpacesRoutes(s);
  const share = installShareRoutes(s);
  // People by id (API.md §1), so a comment's @ menu can name them.
  let n = 0xb0;
  share.directory = share.directory.map((p) => {
    if (p.kind !== "person" || !p.value) return p;
    const pid = p.value === "grace@example.com" ? GRACE_ID : `0190a000-0000-7000-8000-0000000000${(n++).toString(16)}`;
    s.people.set(pid, { id: pid, email: p.value, name: p.label, active: true });
    return { ...p, principal: `person:${pid}`, id: pid };
  });
  const views = installViewRoutes(s);
  const fx = installPageRoutes(s);
  installCommentRoutes(s);

  s.ownSpace();
  const eng = s.addSpace("ENG", "Engineering");
  eng.description = "How we design, build and run the plant software.";
  const ops = s.addSpace("OPS", "Operations", "comment");
  ops.description = "Site procedures and checklists.";
  s.addSpace("HR", "People team", "view");

  const onboarding = s.addPage("ENG", "Onboarding", null, { icon: "👋" });
  const week = s.addPage("ENG", "Your first week", onboarding.id);
  s.addPage("ENG", "Accounts and access", onboarding.id);
  s.addPage("ENG", "Tools we use", onboarding.id);
  const reviews = s.addPage("ENG", "Design reviews");
  const inverter = s.addPage("ENG", "Inverter firmware rollout", reviews.id);
  s.addPage("ENG", "Battery thermal model", reviews.id);
  const runbooks = s.addPage("ENG", "Runbooks", null, { icon: "📘" });
  s.addPage("ENG", "Deploy the controller", runbooks.id);
  s.addPage("ENG", "Restore a backup", runbooks.id);
  const old = s.addPage("ENG", "Old meeting notes");
  s.addPage("OPS", "Site start-up checklist");
  s.addPage("OPS", "Weekly inspection");
  s.addPage("HR", "Holidays 2027");
  s.addPage(s.personalKey, "My notes");
  s.addPage(s.personalKey, "Reading list");

  const before = doc(
    h(1, "Inverter firmware rollout"),
    para("Owner: ", mention(GRACE_ID, "Grace Hopper"), ". Ship the new firmware to the pilot sites first."),
    h(2, "Plan"),
    bullets("Flash two pilot sites", "Watch output for a week", "Roll out to the rest"),
  );
  setBody(s, inverter.id, before);
  fx.addVersion(inverter.id, { label: "First draft" });
  block = 0; // the same block ids, so History compares the edited blocks in place
  const after = doc(
    h(1, "Inverter firmware rollout"),
    para("Owner: ", mention(GRACE_ID, "Grace Hopper"), ". Ship the new firmware to the three pilot sites first, then measure."),
    h(2, "Plan"),
    bullets("Flash three pilot sites", "Watch output and inverter temperature for a week", "Roll out to the rest in two waves"),
    h(2, "Risks"),
    para("A rollback needs the previous image on every controller. Keep it for 30 days."),
  );
  setBody(s, inverter.id, after);
  fx.addVersion(inverter.id);
  setBody(s, week.id, doc(h(1, "Your first week"), para("Welcome! This page lists what to set up on day one."), bullets("Get your laptop", "Join the team chat", "Read the runbooks")));

  seedComment(s, inverter.id, { text: "Can we add the rollback steps here?", author: { id: GRACE_ID, email: "grace@example.com", name: "Grace Hopper", avatar_url: null } });

  s.stars.add(inverter.id);
  s.visits.push({ id: inverter.id, at: new Date().toISOString() }, { id: week.id, at: new Date(Date.now() - 3_600_000).toISOString() });
  views.edited.add(inverter.id);
  old.deleted_at = new Date(Date.now() - 86_400_000).toISOString();
  addTemplate(s, "Meeting notes", { description: "Agenda, notes and actions." });
  setDocsTransport(s);
}
