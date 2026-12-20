// An in-memory Drive server that follows contract/drive.md, with the people directory, `/api/me`
// and `/api/modules` around it. The module's tests talk to it through `transport()`; the visual check serves it
// over HTTP. The app itself never imports this file.
import type { RawResponse, Transport } from "../../api/transport";
import type {
  DriveComment,
  DriveHandover,
  DriveItem,
  DriveLink,
  DriveMember,
  DrivePrincipal,
  DriveQuota,
  DriveShare,
  DriveSpace,
  DriveTrashEntry,
  DriveUpload,
  DriveVersion,
  LinkRole,
  MemberRole,
  ShareRole,
} from "./types";

/** `on`: Drive works. The others answer every Drive call with that "not ready" state; `absent` leaves Drive out of `/api/modules`. */
export type MockMode = "on" | "not_installed" | "not_ready" | "off" | "busy" | "unavailable" | "absent";

export interface MockReply {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
  bytes?: Uint8Array;
  contentType?: string;
}

export interface MockCall {
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
}

export interface MockPerson {
  id: string;
  name: string;
  email: string;
  title: string | null;
  active: boolean;
}

interface Stored {
  id: string;
  drive_id: string;
  parent_id: string | null;
  name: string;
  kind: "file" | "folder";
  mime_type: string | null;
  content: Uint8Array;
  /** The size the list reports; seeds may claim more than they hold. */
  size: number;
  modified_at: string;
  modified_by: string;
  preview: "image" | "sheet" | "page" | null;
  versions: { id: string; content: Uint8Array; size: number; modified_at: string; modified_by: string }[];
}

interface Drive {
  id: string;
  kind: "personal" | "shared";
  name: string;
  description: string | null;
  root_id: string;
  quota_total: number | null;
  owner_id: string | null;
  created_at: string;
}

interface Trashed {
  entry: DriveTrashEntry;
  items: Stored[];
}

interface Upload {
  record: DriveUpload;
  data: Uint8Array[];
  replace: boolean;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

export const ME_ID = "0193a8c4-0000-7000-8000-000000000001";

const PEOPLE: MockPerson[] = [
  { id: ME_ID, name: "Robin Park", email: "robin@example.org", title: "Project lead", active: true },
  { id: "0193a8c4-0000-7000-8000-000000000002", name: "Sam Rivera", email: "sam@example.org", title: "Designer", active: true },
  { id: "0193a8c4-0000-7000-8000-000000000003", name: "Noor Haddad", email: "noor@example.org", title: "Engineer", active: true },
  { id: "0193a8c4-0000-7000-8000-000000000004", name: "Alex Chen", email: "alex@example.org", title: "Analyst", active: true },
  { id: "0193a8c4-0000-7000-8000-000000000005", name: "Jordan Lee", email: "jordan@example.org", title: null, active: false },
];
const TEAMS = [{ id: "0193a8c4-0000-7000-8000-0000000000t1", name: "Design team" }];
const DEPARTMENTS = [{ id: "0193a8c4-0000-7000-8000-0000000000d1", name: "Operations" }];

const personRow = (person: MockPerson) => ({ id: person.id, name: person.name, email: person.email, title: person.title, active: person.active });
/** A character no name may hold: a slash, a backslash or a control character. */
const badChar = (char: string): boolean => char === "/" || char === "\\" || (char.codePointAt(0) ?? 0) < 0x20 || char === "\u007f";
const ok = (body: unknown, status = 200): MockReply => ({ status, body });
const none = (): MockReply => ({ status: 204 });
const fail = (status: number, code: string, message: string, fields?: Record<string, string>): MockReply => ({
  status,
  body: { error: { code, message, hint: "", ...(fields ? { fields } : {}) } },
});
const notFound = (what = "item"): MockReply => fail(404, "not_found", `no such ${what}`);

const NOT_READY: Record<Exclude<MockMode, "on" | "absent">, MockReply> = {
  not_installed: fail(404, "drive_not_installed", "Drive is not installed"),
  not_ready: fail(409, "drive_not_ready", "Drive is starting"),
  off: fail(409, "drive_off", "Drive is turned off"),
  busy: fail(409, "drive_busy", "an install is running"),
  unavailable: fail(503, "drive_unavailable", "the file engine does not answer"),
};

// ---- placeholder content: neutral shapes and words only ----

/** A soft landscape as an SVG, its colours picked by `seed`. */
function landscape(seed: number): Uint8Array {
  const skies = ["#c9d6e8", "#e6d9c8", "#d4e2d4", "#e3d5e6", "#d9dde3"];
  const hills = ["#7d8f7a", "#8f7d6a", "#6d8390", "#857a8f", "#7a8a8a"];
  const sky = skies[seed % skies.length];
  const hill = hills[seed % hills.length];
  return encoder.encode(
    `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="768" viewBox="0 0 1024 768"><rect width="1024" height="768" fill="${sky}"/>` +
      `<circle cx="${700 + (seed % 3) * 60}" cy="210" r="70" fill="#f6efe2" opacity="0.9"/>` +
      `<path d="M0 520 C220 380 420 600 640 470 S900 420 1024 500 V768 H0Z" fill="${hill}" opacity="0.75"/>` +
      `<path d="M0 620 C260 540 520 700 760 600 S960 580 1024 610 V768 H0Z" fill="${hill}"/></svg>`,
  );
}

/** A page of grey text lines, the way a document's preview looks. */
function pagePreview(title: string): Uint8Array {
  const lines = Array.from({ length: 16 }, (_, n) => `<rect x="96" y="${210 + n * 34}" width="${560 - ((n * 53) % 180)}" height="12" rx="3" fill="#d7d3cc"/>`).join("");
  return encoder.encode(
    `<svg xmlns="http://www.w3.org/2000/svg" width="768" height="994" viewBox="0 0 768 994"><rect width="768" height="994" fill="#ffffff"/>` +
      `<text x="96" y="150" font-family="Helvetica, Arial, sans-serif" font-size="34" fill="#2a2927">${escapeXml(title)}</text>${lines}</svg>`,
  );
}

/** A small spreadsheet grid. */
function sheetPreview(): Uint8Array {
  const cells: string[] = [];
  for (let row = 0; row < 14; row += 1) {
    for (let col = 0; col < 6; col += 1) {
      const x = 40 + col * 150;
      const y = 40 + row * 44;
      cells.push(`<rect x="${x}" y="${y}" width="150" height="44" fill="${row === 0 ? "#eeebe5" : "#ffffff"}" stroke="#d7d3cc"/>`);
      if (row > 0 && col > 0) cells.push(`<text x="${x + 130}" y="${y + 28}" text-anchor="end" font-family="Helvetica, Arial, sans-serif" font-size="16" fill="#4a4743">${((row * 37 + col * 91) % 900) + 100}</text>`);
    }
  }
  return encoder.encode(`<svg xmlns="http://www.w3.org/2000/svg" width="980" height="700" viewBox="0 0 980 700"><rect width="980" height="700" fill="#ffffff"/>${cells.join("")}</svg>`);
}

const escapeXml = (text: string): string => text.replace(/[<>&"]/g, (char) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[char] ?? char);

/** A one-page PDF with a title and a few lines of text, its cross-reference table counted right. */
export function samplePdf(title: string, lines: readonly string[]): Uint8Array {
  const text = [`BT /F1 22 Tf 72 720 Td (${title}) Tj ET`, ...lines.map((line, n) => `BT /F1 12 Tf 72 ${680 - n * 20} Td (${line}) Tj ET`)].join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return encoder.encode(out);
}

function lower(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
}

/** Reads a multipart body into its text fields and its one file. */
async function multipart(body: Uint8Array | undefined, contentType: string): Promise<{ fields: Record<string, string>; file: { name: string; type: string; bytes: Uint8Array } | null }> {
  const form = await new Response(body as BodyInit | undefined, { headers: { "content-type": contentType } }).formData();
  const fields: Record<string, string> = {};
  let file: { name: string; type: string; bytes: Uint8Array } | null = null;
  for (const [key, value] of form.entries()) {
    if (typeof value === "string") fields[key] = value;
    else file = { name: (value as File).name, type: value.type, bytes: new Uint8Array(await value.arrayBuffer()) };
  }
  return { fields, file };
}

export interface MockOptions {
  /** The clock; seeds are placed before it. */
  now?: () => number;
  mode?: MockMode;
  /** Seed the placeholder drives, folders and files (default true). */
  seed?: boolean;
}

/** The in-memory server. */
export class DriveMock {
  mode: MockMode;
  readonly calls: MockCall[] = [];
  readonly people: MockPerson[] = PEOPLE.map((person) => ({ ...person }));
  me: MockPerson = this.people[0] as MockPerson;
  /** `drive:*` permissions of the signed-in person; admins hold all. */
  permissions: string[] = ["drive:read", "drive:write", "drive:share_public", "drive:admin"];
  roles: string[] = ["admin"];
  readonly drives = new Map<string, Drive>();
  readonly items = new Map<string, Stored>();
  readonly members = new Map<string, DriveMember[]>();
  readonly shares = new Map<string, DriveShare[]>();
  readonly links = new Map<string, DriveLink[]>();
  readonly comments = new Map<string, DriveComment[]>();
  readonly trash = new Map<string, Trashed[]>();
  readonly uploads = new Map<string, Upload>();
  readonly handovers: DriveHandover[] = [];
  /** Public link passwords by link id. */
  readonly passwords = new Map<string, string>();
  /** Items shared with the signed-in person: item id to who shared it and when. */
  readonly sharedWithMe = new Map<string, { by: string; at: string }>();
  private readonly listeners = new Set<(change: { kind: string; drive_id: string | null; item_id: string | null }) => void>();
  private counter = 0;
  private readonly now: () => number;
  personal = "";

  constructor(options: MockOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.mode = options.mode ?? "on";
    this.personal = this.addDrive("personal", `${this.me.name}`, null, null, this.me.id).id;
    if (options.seed !== false) this.seed();
  }

  // ---- building blocks ----

  private nextId(prefix: string): string {
    this.counter += 1;
    return `${prefix}$${this.counter.toString(36).padStart(4, "0")}!x`;
  }

  private ago(minutes: number): string {
    return new Date(this.now() - minutes * 60_000).toISOString();
  }

  addDrive(kind: "personal" | "shared", name: string, description: string | null, quota: number | null, owner: string | null): Drive {
    const id = this.nextId(kind === "personal" ? "dp" : "ds");
    const root_id = this.nextId("root");
    const drive: Drive = { id, kind, name, description, root_id, quota_total: quota, owner_id: owner, created_at: this.ago(60 * 24 * 40) };
    this.drives.set(id, drive);
    this.items.set(root_id, { id: root_id, drive_id: id, parent_id: null, name, kind: "folder", mime_type: null, content: new Uint8Array(), size: 0, modified_at: drive.created_at, modified_by: this.me.name, preview: null, versions: [] });
    if (kind === "shared") this.members.set(id, []);
    return drive;
  }

  addFolder(parent: string, name: string, minutes = 600, by = this.me.name): Stored {
    const at = this.items.get(parent);
    if (!at) throw new Error(`no folder ${parent}`);
    const folder: Stored = { id: this.nextId("it"), drive_id: at.drive_id, parent_id: parent, name, kind: "folder", mime_type: null, content: new Uint8Array(), size: 0, modified_at: this.ago(minutes), modified_by: by, preview: null, versions: [] };
    this.items.set(folder.id, folder);
    return folder;
  }

  addFile(parent: string, name: string, mime: string | null, content: Uint8Array | string, options: { size?: number; minutes?: number; by?: string; preview?: Stored["preview"] } = {}): Stored {
    const at = this.items.get(parent);
    if (!at) throw new Error(`no folder ${parent}`);
    const bytes = typeof content === "string" ? encoder.encode(content) : content;
    const file: Stored = {
      id: this.nextId("it"),
      drive_id: at.drive_id,
      parent_id: parent,
      name,
      kind: "file",
      mime_type: mime,
      content: bytes,
      size: options.size ?? bytes.length,
      modified_at: this.ago(options.minutes ?? 120),
      modified_by: options.by ?? this.me.name,
      preview: options.preview ?? null,
      versions: [],
    };
    this.items.set(file.id, file);
    return file;
  }

  rootOf(driveId: string): string {
    return this.drives.get(driveId)?.root_id ?? "";
  }

  person(id: string): MockPerson | undefined {
    return this.people.find((person) => person.id === id);
  }

  /** Hears every change, as `drive.events` sends them. */
  onChange(listener: (change: { kind: string; drive_id: string | null; item_id: string | null }) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(kind: string, driveId: string | null, itemId: string | null): void {
    for (const listener of this.listeners) listener({ kind, drive_id: driveId, item_id: itemId });
  }

  private seed(): void {
    const sam = this.people[1] as MockPerson;
    const noor = this.people[2] as MockPerson;
    const jordan = this.people[4] as MockPerson;
    const root = this.rootOf(this.personal);
    const projects = this.addFolder(root, "Projects", 60 * 26);
    this.addFolder(root, "Photos", 60 * 50);
    const receipts = this.addFolder(root, "Receipts", 60 * 24 * 9);
    const photos = [...this.items.values()].find((item) => item.name === "Photos") as Stored;
    const budget = this.addFile(root, "Budget 2027.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "sheet", { size: 48_213, minutes: 35, by: sam.name, preview: "sheet" });
    budget.versions.push(
      { id: this.nextId("v"), content: encoder.encode("v2"), size: 47_100, modified_at: this.ago(60 * 20), modified_by: this.me.name },
      { id: this.nextId("v"), content: encoder.encode("v1"), size: 31_002, modified_at: this.ago(60 * 24 * 3), modified_by: sam.name },
    );
    this.addFile(root, "Floor plan.pdf", "application/pdf", samplePdf("Floor plan", ["Ground floor: entrance, two rooms, kitchen.", "First floor: three rooms and a terrace.", "Measurements are in meters."]), { minutes: 60 * 5, preview: "page" });
    this.addFile(root, "Meeting notes.md", "text/markdown", "# Weekly meeting\n\n- Agree on the schedule for the next sprint.\n- Order the new chairs.\n- Book the room for the review on Friday.\n", { minutes: 60 * 2 });
    this.addFile(root, "Proposal draft.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "doc", { size: 182_400, minutes: 60 * 24 * 2, preview: "page" });
    this.addFile(root, "Team offsite.jpg", "image/jpeg", landscape(1), { size: 2_841_002, minutes: 60 * 24 * 6, preview: "image" });
    this.addFile(root, "Quarterly review.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation", "deck", { size: 3_120_400, minutes: 60 * 24 * 12, preview: null });
    const website = this.addFolder(projects.id, "Website refresh", 60 * 30);
    this.addFile(projects.id, "Timeline.pdf", "application/pdf", samplePdf("Timeline", ["March: research.", "April: design.", "May: build and test."]), { minutes: 60 * 26, preview: "page" });
    this.addFile(website.id, "Sitemap.txt", "text/plain", "Home\nAbout\nServices\nContact\n", { minutes: 60 * 31 });
    for (let n = 1; n <= 5; n += 1) this.addFile(photos.id, `Walk ${n}.jpg`, "image/jpeg", landscape(n + 1), { size: 1_900_000 + n * 211_000, minutes: 60 * (50 + n), preview: "image" });
    this.addFile(receipts.id, "Chairs.pdf", "application/pdf", samplePdf("Receipt", ["4 chairs", "Paid by card"]), { minutes: 60 * 24 * 9, preview: "page" });

    const budgetComments: DriveComment[] = [
      { id: this.nextId("c"), item_id: budget.id, author_id: sam.id, author_name: sam.name, body: `Can you check the totals for March? @[${this.me.name}](person:${this.me.id})`, created_at: this.ago(30), edited_at: null },
    ];
    this.comments.set(budget.id, budgetComments);
    this.shares.set(budget.id, [{ id: this.nextId("sh"), item_id: budget.id, target: this.principal({ person_id: sam.id }) as DrivePrincipal, role: "editor", expires_at: null, created_at: this.ago(60 * 24) }]);
    const plan = [...this.items.values()].find((item) => item.name === "Floor plan.pdf") as Stored;
    const planLink: DriveLink = { id: this.nextId("ln"), item_id: plan.id, url: "", role: "view", has_password: false, expires_at: new Date(this.now() + 6 * 86_400_000).toISOString(), name: "For the builder", created_at: this.ago(60 * 3) };
    planLink.url = `/drive/s/${encodeURIComponent(planLink.id)}`;
    this.links.set(plan.id, [planLink]);

    // Another person's drive: a folder and a file they shared with me.
    const samDrive = this.addDrive("personal", sam.name, null, null, sam.id);
    const plans = this.addFolder(samDrive.root_id, "Shared plans", 60 * 8, sam.name);
    this.addFile(plans.id, "Kitchen layout.pdf", "application/pdf", samplePdf("Kitchen layout", ["Island in the middle.", "Window above the sink."]), { minutes: 60 * 8, by: sam.name, preview: "page" });
    this.shares.set(plans.id, [{ id: this.nextId("sh"), item_id: plans.id, target: this.principal({ person_id: this.me.id }) as DrivePrincipal, role: "editor", expires_at: null, created_at: this.ago(60 * 8) }]);
    this.sharedWithMe.set(plans.id, { by: sam.name, at: this.ago(60 * 8) });
    const noorDrive = this.addDrive("personal", noor.name, null, null, noor.id);
    const roadmap = this.addFile(noorDrive.root_id, "Roadmap.pdf", "application/pdf", samplePdf("Roadmap", ["Phase one.", "Phase two."]), { minutes: 60 * 24, by: noor.name, preview: "page" });
    this.shares.set(roadmap.id, [{ id: this.nextId("sh"), item_id: roadmap.id, target: this.principal({ person_id: this.me.id }) as DrivePrincipal, role: "viewer", expires_at: null, created_at: this.ago(60 * 24) }]);
    this.sharedWithMe.set(roadmap.id, { by: noor.name, at: this.ago(60 * 24) });

    // A person who left: their files in a folder named after them, handed to me.
    const leaverDrive = this.addDrive("personal", jordan.name, null, null, jordan.id);
    const handed = this.addFolder(leaverDrive.root_id, jordan.name, 60 * 24 * 2, jordan.name);
    this.addFile(handed.id, "Handbook.pdf", "application/pdf", samplePdf("Handbook", ["Welcome.", "How we work."]), { minutes: 60 * 24 * 30, by: jordan.name, preview: "page" });
    this.addFile(handed.id, "Suppliers.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "sheet", { size: 22_000, minutes: 60 * 24 * 40, by: jordan.name, preview: "sheet" });
    this.addFolder(handed.id, "Archive", 60 * 24 * 60, jordan.name);
    this.shares.set(handed.id, [{ id: this.nextId("sh"), item_id: handed.id, target: this.principal({ person_id: this.me.id }) as DrivePrincipal, role: "editor", expires_at: null, created_at: this.ago(60 * 24 * 2) }]);
    // The server shares the folder with the receiver, so it is also under Shared with me.
    this.sharedWithMe.set(handed.id, { by: jordan.name, at: this.ago(60 * 24 * 2) });
    this.handovers.push({
      id: this.nextId("ho"),
      status: "open",
      leaver_id: jordan.id,
      leaver_name: jordan.name,
      leaver_email: jordan.email,
      receiver_id: this.me.id,
      receiver_name: this.me.name,
      drive_id: leaverDrive.id,
      folder_id: handed.id,
      folder_name: handed.name,
      reason: null,
      created_by: this.me.id,
      created_at: this.ago(60 * 24 * 2),
      removed_at: null,
    });
    // Someone deleted while Drive was off: their files wait for an admin.
    const casey = this.addDrive("personal", "Casey Morgan", null, null, "0193a8c4-0000-7000-8000-000000000006");
    this.addFile(casey.root_id, "Field notes.txt", "text/plain", "Notes from the site visit.", { minutes: 60 * 24 * 9, by: "Casey Morgan" });
    this.handovers.push({
      id: this.nextId("ho"),
      status: "pending",
      leaver_id: "0193a8c4-0000-7000-8000-000000000006",
      leaver_name: "Casey Morgan",
      leaver_email: "casey@example.org",
      receiver_id: null,
      receiver_name: null,
      drive_id: casey.id,
      folder_id: null,
      folder_name: null,
      reason: "Drive was turned off.",
      created_by: this.me.id,
      created_at: this.ago(60 * 5),
      removed_at: null,
    });

    // Shared drives.
    const design = this.addDrive("shared", "Design", "Brand, layouts and photos", 50 * GIB, null);
    this.members.set(design.id, [
      { id: this.nextId("m"), drive_id: design.id, target: this.principal({ person_id: this.me.id }) as DrivePrincipal, role: "manager", expires_at: null },
      { id: this.nextId("m"), drive_id: design.id, target: this.principal({ person_id: sam.id }) as DrivePrincipal, role: "editor", expires_at: null },
      { id: this.nextId("m"), drive_id: design.id, target: this.principal({ group_id: TEAMS[0]?.id }) as DrivePrincipal, role: "viewer", expires_at: null },
    ]);
    const brand = this.addFolder(design.root_id, "Brand", 60 * 70, sam.name);
    this.addFile(brand.id, "Colors.pdf", "application/pdf", samplePdf("Colors", ["Paper, fog, stone."]), { minutes: 60 * 70, by: sam.name, preview: "page" });
    this.addFile(design.root_id, "Moodboard.png", "image/png", landscape(4), { size: 4_200_000, minutes: 60 * 4, by: sam.name, preview: "image" });
    const field = this.addDrive("shared", "Field operations", "Checklists and site reports", null, null);
    this.members.set(field.id, [
      { id: this.nextId("m"), drive_id: field.id, target: this.principal({ person_id: noor.id }) as DrivePrincipal, role: "manager", expires_at: null },
      { id: this.nextId("m"), drive_id: field.id, target: this.principal({ group_id: DEPARTMENTS[0]?.id }) as DrivePrincipal, role: "editor", expires_at: null },
      { id: this.nextId("m"), drive_id: field.id, target: this.principal({ person_id: this.me.id }) as DrivePrincipal, role: "editor", expires_at: null },
    ]);
    this.addFile(field.root_id, "Site checklist.md", "text/markdown", "- Gloves\n- Helmet\n- Water\n", { minutes: 60 * 6, by: noor.name });

    // The trash.
    const oldLogo = this.addFile(root, "Old logo.png", "image/png", landscape(3), { size: 88_000, minutes: 60 * 24 * 20, preview: "image" });
    this.moveToTrash(oldLogo.id, this.ago(60 * 24));
    const draft = this.addFile(root, "Draft v1.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "doc", { size: 64_000, minutes: 60 * 24 * 15 });
    this.moveToTrash(draft.id, this.ago(60 * 5));
  }

  // ---- views of the stored records ----

  private principal(target: { person_id?: string; group_id?: string }): DrivePrincipal | null {
    if (target.person_id) {
      const person = this.person(target.person_id);
      return person ? { kind: "person", id: person.id, name: person.name, email: person.email } : null;
    }
    const group = [...TEAMS, ...DEPARTMENTS].find((one) => one.id === target.group_id);
    return group ? { kind: "group", id: group.id, name: group.name, email: null } : null;
  }

  /** The signed-in person's role on a drive, or null when they are not a member. */
  private driveRole(driveId: string): MemberRole | null {
    const drive = this.drives.get(driveId);
    if (!drive) return null;
    if (drive.kind === "personal") return drive.owner_id === this.me.id ? "manager" : null;
    const mine = (this.members.get(driveId) ?? []).filter((member) => member.target.kind === "group" || member.target.id === this.me.id);
    const order: MemberRole[] = ["manager", "editor", "viewer"];
    return order.find((role) => mine.some((member) => member.role === role)) ?? null;
  }

  /** The shared item above `id` (or itself) that gives the signed-in person access, with its role. */
  private viaShare(id: string): { root: Stored; role: ShareRole } | null {
    let at = this.items.get(id);
    while (at) {
      const share = (this.shares.get(at.id) ?? []).find((one) => one.target.kind === "person" && one.target.id === this.me.id);
      if (share) return { root: at, role: share.role };
      at = at.parent_id ? this.items.get(at.parent_id) : undefined;
    }
    return null;
  }

  private access(item: Stored): MemberRole | ShareRole | null {
    return this.driveRole(item.drive_id) ?? this.viaShare(item.id)?.role ?? null;
  }

  private handoverOf(folderId: string): DriveHandover | undefined {
    return this.handovers.find((one) => one.folder_id === folderId && one.receiver_id === this.me.id && !one.removed_at);
  }

  private pathOf(item: Stored): string {
    const names: string[] = [];
    let at: Stored | undefined = item;
    while (at && at.parent_id) {
      names.unshift(at.name);
      at = this.items.get(at.parent_id);
    }
    return `/${names.join("/")}`;
  }

  private sizeOf(item: Stored): number {
    if (item.kind === "file") return item.size;
    return [...this.items.values()].filter((child) => child.parent_id === item.id).reduce((sum, child) => sum + this.sizeOf(child), 0);
  }

  private view(item: Stored): DriveItem {
    const role = this.access(item);
    const edit = role === "manager" || role === "editor";
    const handover = item.kind === "folder" ? this.handoverOf(item.id) : undefined;
    return {
      id: item.id,
      drive_id: item.drive_id,
      parent_id: item.parent_id,
      name: item.name,
      path: this.pathOf(item),
      kind: item.kind,
      size: this.sizeOf(item),
      mime_type: item.mime_type,
      etag: `"${item.id}-${item.modified_at}"`,
      modified_at: item.modified_at,
      modified_by: item.modified_by,
      can_edit: edit,
      can_share: edit,
      can_delete: edit,
      shared: (this.shares.get(item.id)?.length ?? 0) + (this.links.get(item.id)?.length ?? 0) > 0,
      has_preview: item.preview !== null,
      handover: handover ? { id: handover.id, from_name: handover.leaver_name } : null,
    };
  }

  private quota(driveId: string): DriveQuota {
    const drive = this.drives.get(driveId);
    const used = drive ? this.sizeOf(this.items.get(drive.root_id) as Stored) : 0;
    const total = drive?.kind === "personal" && drive.owner_id === this.me.id ? (drive.quota_total ?? 10 * GIB) : (drive?.quota_total ?? null);
    const share = total ? used / total : 0;
    const state = share >= 1 ? "exceeded" : share > 0.9 ? "critical" : share > 0.75 ? "nearing" : "normal";
    return { total, used, remaining: total === null ? null : Math.max(0, total - used), state };
  }

  private space(drive: Drive): DriveSpace {
    return {
      id: drive.id,
      kind: drive.kind,
      name: drive.kind === "personal" ? "My drive" : drive.name,
      description: drive.description,
      root_id: drive.root_id,
      quota: this.quota(drive.id),
      role: this.driveRole(drive.id) ?? "viewer",
      owner_id: drive.owner_id,
      created_at: drive.created_at,
      modified_at: drive.created_at,
    };
  }

  private resolveDrive(id: string | undefined | null): Drive | undefined {
    if (!id || id === "personal") return this.drives.get(this.personal);
    const drive = this.drives.get(id);
    return drive && (this.driveRole(drive.id) || [...this.items.values()].some((item) => item.drive_id === drive.id && this.viaShare(item.id))) ? drive : undefined;
  }

  private visible(id: string): Stored | undefined {
    const item = this.items.get(id);
    return item && this.access(item) ? item : undefined;
  }

  private children(parent: string): Stored[] {
    return [...this.items.values()]
      .filter((item) => item.parent_id === parent)
      .toSorted((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) : a.kind === "folder" ? -1 : 1));
  }

  private crumbs(item: Stored): { id: string; name: string }[] {
    const chain: { id: string; name: string }[] = [];
    let at: Stored | undefined = item;
    const own = this.driveRole(item.drive_id) !== null;
    while (at) {
      const drive = this.drives.get(at.drive_id);
      chain.unshift({ id: at.id, name: at.parent_id === null && drive ? this.space(drive).name : at.name });
      // Outside the caller's drives the chain starts at the item that was shared with them.
      if (!own && (this.shares.get(at.id) ?? []).some((share) => share.target.id === this.me.id)) break;
      at = at.parent_id ? this.items.get(at.parent_id) : undefined;
    }
    return chain;
  }

  private nameTaken(parent: string, name: string, except?: string): boolean {
    return [...this.items.values()].some((item) => item.parent_id === parent && item.id !== except && item.name.toLowerCase() === name.toLowerCase());
  }

  private nameProblem(name: unknown): MockReply | null {
    if (typeof name !== "string" || !name.length || name.length > 255 || name !== name.trim() || name === "." || name === ".." || [...name].some(badChar)) {
      return fail(400, "drive_invalid_name", "that name cannot be used", { name: "Use 1 to 255 characters, without slashes." });
    }
    return null;
  }

  private subtree(id: string): Stored[] {
    const out: Stored[] = [];
    const walk = (at: string) => {
      const item = this.items.get(at);
      if (!item) return;
      out.push(item);
      for (const child of this.children(at)) walk(child.id);
    };
    walk(id);
    return out;
  }

  moveToTrash(id: string, at = this.ago(0)): void {
    const item = this.items.get(id);
    if (!item) return;
    const items = this.subtree(id);
    for (const one of items) this.items.delete(one.id);
    const entry: DriveTrashEntry = { id: this.nextId("tr"), drive_id: item.drive_id, name: item.name, kind: item.kind, size: items.filter((one) => one.kind === "file").reduce((sum, one) => sum + one.size, 0), original_path: this.pathOfParent(item), deleted_at: at };
    this.trash.set(item.drive_id, [{ entry, items }, ...(this.trash.get(item.drive_id) ?? [])]);
  }

  private pathOfParent(item: Stored): string {
    const parent = item.parent_id ? this.items.get(item.parent_id) : undefined;
    const base = parent ? this.pathOf(parent) : "/";
    return `${base === "/" ? "" : base}/${item.name}`;
  }

  // ---- the HTTP surface ----

  /** One request: `url` is a path with its query. JSON and multipart bodies are read as the server reads them. */
  async handle(method: string, url: string, headers: Record<string, string> = {}, body?: Uint8Array): Promise<MockReply> {
    const [path = "", search = ""] = url.split("?");
    const query = Object.fromEntries(new URLSearchParams(search));
    const head = lower(headers);
    const type = head["content-type"] ?? "";
    let parsed: unknown;
    if (body?.length && type.includes("json")) parsed = JSON.parse(decoder.decode(body));
    this.calls.push({ method, path, query, body: parsed });
    if (path === "/healthz") return ok({ ok: true, version: "0.3.0", mode: "ready" });
    if (path === "/api/me") return ok({ id: this.me.id, email: this.me.email, name: this.me.name, roles: this.roles, permissions: this.permissions, photo_url: null });
    if (path === "/api/modules") {
      const drive = this.mode === "absent" ? [] : [{ id: "drive", name: "Drive", enabled: true, kind: "built_in" }];
      return ok({ items: [...drive, { id: "people", name: "People", enabled: true, kind: "built_in" }, { id: "notify", name: "Notify", enabled: true, kind: "built_in" }] });
    }
    if (path.startsWith("/api/v1/people")) return this.peopleRoute(method, path, query);
    if (!path.startsWith("/api/v1/drive/") && path !== "/api/v1/drive") return notFound("route");
    if (this.mode !== "on" && this.mode !== "absent") {
      // Admin routes and the hand-over list answer without the engine.
      const engineFree = path.startsWith("/api/v1/drive/admin") || path.startsWith("/api/v1/drive/handovers");
      if (!(engineFree && this.mode !== "unavailable")) return NOT_READY[this.mode];
    }
    const parts = path.slice("/api/v1/drive/".length).split("/").filter(Boolean).map((part) => decodeURIComponent(part));
    try {
      return await this.driveRoute(method, parts, query, head, parsed, body, type);
    } catch (error) {
      return fail(500, "internal", error instanceof Error ? error.message : String(error));
    }
  }

  /** A `Transport` over `handle`, for tests: `useTransport(mock.transport())`. */
  transport(): Transport {
    return {
      request: async (method, path, headers, body): Promise<RawResponse> => toRaw(await this.handle(method, path, headers, body)),
      stream: () => () => undefined,
      url: (path) => path,
    };
  }

  private peopleRoute(method: string, path: string, query: Record<string, string>): MockReply {
    const rest = path.slice("/api/v1/people".length).split("/").filter(Boolean).map((part) => decodeURIComponent(part));
    if (method !== "GET") return fail(405, "method_not_allowed", "only reads here");
    if (!rest.length) {
      const q = (query.q ?? "").toLowerCase();
      return ok({ items: this.people.filter((person) => person.active && (!q || person.name.toLowerCase().includes(q) || person.email.includes(q))).map(personRow), next_cursor: null });
    }
    if (rest[0] === "teams" && rest.length === 1) return ok({ items: TEAMS, next_cursor: null });
    if (rest[0] === "departments" && rest.length === 1) return ok({ items: DEPARTMENTS, next_cursor: null });
    const person = this.person(rest[0] ?? "");
    if (!person || rest.length > 1) return notFound("person");
    return ok(personRow(person));
  }

  private async driveRoute(method: string, parts: string[], query: Record<string, string>, head: Record<string, string>, body: unknown, raw: Uint8Array | undefined, type: string): Promise<MockReply> {
    const [section, id, sub, subId, last] = parts;
    const input = (body ?? {}) as Record<string, unknown>;
    switch (section) {
      case "drives":
        return this.drivesRoute(method, id, sub, subId, last, input);
      case "items":
        if (!id) return method === "GET" ? this.list(query) : notFound("route");
        return this.itemRoute(method, id, sub, subId, last, input, raw, type);
      case "folders":
        return method === "POST" ? this.createFolder(input) : notFound("route");
      case "uploads":
        return this.uploadRoute(method, id, head, input, raw);
      case "shared":
        return ok({
          items: [...this.sharedWithMe.entries()].flatMap(([itemId, meta]) => {
            const item = this.items.get(itemId);
            return item ? [{ item: this.view(item), shared_by: meta.by, shared_at: meta.at }] : [];
          }),
          next_cursor: null,
        });
      case "search":
        return this.search(query);
      case "quota":
        return ok(this.quota(this.personal));
      case "handovers":
        if (method === "GET") {
          const everyone = query.all === "true" || query.status === "pending";
          const items = this.handovers.filter(
            (one) => !one.removed_at && (everyone || one.receiver_id === this.me.id) && (!query.status || one.status === query.status),
          );
          return ok({ items, next_cursor: null });
        }
        if (method === "POST" && id && sub === "assign") return this.assignHandover(id, String(input.receiver ?? ""));
        if (method === "DELETE" && id) return this.removeHandover(id);
        return notFound("route");
      case "dl":
        return this.download(id ?? "");
      case "public":
        return this.publicRoute(method, id ?? "", sub, query, head, raw, type);
      case "sync":
        return ok({ url: "https://files.example.org", ready: true, needs_domain: false, username: this.me.email });
      case "app-tokens":
        return this.appTokens(method, id, input);
      case "admin":
        return this.adminRoute(method, id, input);
      default:
        return notFound("route");
    }
  }

  // drives and members

  private drivesRoute(method: string, id: string | undefined, sub: string | undefined, subId: string | undefined, last: string | undefined, input: Record<string, unknown>): MockReply {
    if (!id) {
      if (method === "GET") {
        const mine = [...this.drives.values()].filter((drive) => this.driveRole(drive.id) !== null);
        const personal = mine.filter((drive) => drive.kind === "personal");
        const shared = mine.filter((drive) => drive.kind === "shared").toSorted((a, b) => a.name.localeCompare(b.name));
        return ok({ items: [...personal, ...shared].map((drive) => this.space(drive)), next_cursor: null });
      }
      if (method === "POST") {
        const problem = this.nameProblem(input.name);
        if (problem) return problem;
        if (input.quota !== undefined && input.quota !== null && !this.permissions.includes("drive:admin")) return fail(403, "forbidden", "setting a quota needs drive:admin");
        const drive = this.addDrive("shared", String(input.name), (input.description as string | null | undefined) ?? null, (input.quota as number | null | undefined) ?? null, null);
        this.members.set(drive.id, [{ id: this.nextId("m"), drive_id: drive.id, target: this.principal({ person_id: this.me.id }) as DrivePrincipal, role: "manager", expires_at: null }]);
        this.changed("drives", drive.id, null);
        return ok(this.space(drive), 201);
      }
      return notFound("route");
    }
    const drive = this.resolveDrive(id);
    if (!drive) return notFound("drive");
    const role = this.driveRole(drive.id);
    if (sub === "members") return this.membersRoute(method, drive, role, subId, input);
    if (sub === "trash") return this.trashRoute(method, drive, subId, last, input);
    if (sub) return notFound("route");
    if (method === "GET") return ok(this.space(drive));
    if (method === "PATCH") {
      if (drive.kind === "personal") return fail(409, "drive_personal_drive", "personal drives cannot be changed here");
      if ((input.name !== undefined || input.description !== undefined) && role !== "manager") return fail(403, "drive_denied", "only managers change a drive");
      if (input.quota !== undefined && !this.permissions.includes("drive:admin")) return fail(403, "forbidden", "setting a quota needs drive:admin");
      if (input.name !== undefined) {
        const problem = this.nameProblem(input.name);
        if (problem) return problem;
        drive.name = String(input.name);
      }
      if (input.description !== undefined) drive.description = (input.description as string | null) || null;
      if (input.quota !== undefined) drive.quota_total = input.quota as number | null;
      this.changed("drives", drive.id, null);
      return ok(this.space(drive));
    }
    if (method === "DELETE") {
      if (drive.kind === "personal") return fail(409, "drive_personal_drive", "personal drives cannot be deleted");
      if (role !== "manager" && !this.permissions.includes("drive:admin")) return fail(403, "drive_denied", "only managers delete a drive");
      for (const item of this.items.values()) if (item.drive_id === drive.id) this.items.delete(item.id);
      this.drives.delete(drive.id);
      this.changed("drives", drive.id, null);
      return none();
    }
    return notFound("route");
  }

  private membersRoute(method: string, drive: Drive, role: MemberRole | null, memberId: string | undefined, input: Record<string, unknown>): MockReply {
    if (drive.kind === "personal") return fail(409, "drive_personal_drive", "personal drives have no members");
    const list = this.members.get(drive.id) ?? [];
    if (method === "GET" && !memberId) return ok({ items: list, next_cursor: null });
    if (role !== "manager" && !this.permissions.includes("drive:admin")) return fail(403, "drive_denied", "only managers change members");
    if (method === "POST" && !memberId) {
      const target = this.target(input);
      if ("status" in target) return target;
      if (list.some((member) => member.target.kind === target.kind && member.target.id === target.id)) return fail(409, "already_exists", `${target.name} is already a member`);
      const member: DriveMember = { id: this.nextId("m"), drive_id: drive.id, target, role: (input.role as MemberRole) ?? "viewer", expires_at: (input.expires_at as string | null) ?? null };
      this.members.set(drive.id, [...list, member]);
      this.changed("drives", drive.id, null);
      return ok(member, 201);
    }
    const member = list.find((one) => one.id === memberId);
    if (!member) return notFound("member");
    const managers = list.filter((one) => one.role === "manager");
    if (method === "PATCH") {
      if (member.role === "manager" && input.role && input.role !== "manager" && managers.length === 1) return fail(409, "drive_last_manager", "a shared drive needs a manager");
      if (input.role) member.role = input.role as MemberRole;
      if (input.expires_at !== undefined) member.expires_at = input.expires_at as string | null;
      this.changed("drives", drive.id, null);
      return ok(member);
    }
    if (method === "DELETE") {
      if (member.role === "manager" && managers.length === 1) return fail(409, "drive_last_manager", "a shared drive needs a manager");
      this.members.set(drive.id, list.filter((one) => one.id !== member.id));
      this.changed("drives", drive.id, null);
      return none();
    }
    return notFound("route");
  }

  private target(input: Record<string, unknown>): DrivePrincipal | MockReply {
    const person = typeof input.person_id === "string" ? input.person_id : undefined;
    const group = typeof input.group_id === "string" ? input.group_id : undefined;
    if (Boolean(person) === Boolean(group)) return fail(400, "invalid_request", "name exactly one of person_id and group_id");
    return this.principal({ person_id: person, group_id: group }) ?? fail(400, "invalid_request", "no such person or group", person ? { person_id: "No such person." } : { group_id: "No such group." });
  }

  // files and folders

  private list(query: Record<string, string>): MockReply {
    let folder: Stored | undefined;
    if (query.parent_id) folder = this.visible(query.parent_id);
    else {
      const drive = this.resolveDrive(query.drive_id);
      folder = drive ? this.items.get(drive.root_id) : undefined;
      if (folder && !this.access(folder)) folder = undefined;
    }
    if (!folder || folder.kind !== "folder") return notFound("folder");
    let items = this.children(folder.id).map((item) => this.view(item));
    if (folder.id === this.rootOf(this.personal)) {
      const handed = this.handovers.filter((one) => one.receiver_id === this.me.id && !one.removed_at).flatMap((one) => {
        const handedFolder = one.folder_id ? this.items.get(one.folder_id) : undefined;
        return handedFolder ? [this.view(handedFolder)] : [];
      });
      items = [...handed, ...items];
    }
    const limit = Number(query.limit ?? 50);
    return ok({ items: items.slice(0, limit), next_cursor: null, folder: this.view(folder), crumbs: this.crumbs(folder) });
  }

  private canEdit(item: Stored): boolean {
    const role = this.access(item);
    return role === "manager" || role === "editor";
  }

  private createFolder(input: Record<string, unknown>): MockReply {
    const problem = this.nameProblem(input.name);
    if (problem) return problem;
    const parent = typeof input.parent_id === "string" ? this.visible(input.parent_id) : this.items.get(this.resolveDrive(input.drive_id as string | undefined)?.root_id ?? "");
    if (!parent || parent.kind !== "folder") return notFound("folder");
    if (!this.canEdit(parent)) return fail(403, "drive_denied", "you can only view this folder");
    if (this.nameTaken(parent.id, String(input.name))) return fail(409, "already_exists", `there is already something called ${String(input.name)} here`);
    const folder = this.addFolder(parent.id, String(input.name), 0);
    this.changed("items", folder.drive_id, folder.id);
    return ok(this.view(folder), 201);
  }

  private textOf(item: Stored): string | null {
    const mime = item.mime_type ?? "";
    if (mime.startsWith("text/") || /\.(md|txt|csv|json)$/i.test(item.name)) return decoder.decode(item.content);
    return null;
  }

  private async itemRoute(method: string, id: string, sub: string | undefined, subId: string | undefined, last: string | undefined, input: Record<string, unknown>, raw: Uint8Array | undefined, type: string): Promise<MockReply> {
    const item = this.visible(id);
    if (!item) return notFound();
    switch (sub) {
      case undefined:
        break;
      case "copy":
        return method === "POST" ? this.copy(item, input) : notFound("route");
      case "content":
        if (method === "GET") return { status: 200, bytes: item.content, contentType: item.mime_type ?? "application/octet-stream", headers: { "content-disposition": `attachment; filename="${item.name}"` } };
        if (method === "PUT") {
          const { file } = await multipart(raw, type);
          if (!file) return fail(400, "invalid_request", "no file");
          if (!this.canEdit(item)) return fail(403, "drive_denied", "you can only view this file");
          item.versions.unshift({ id: this.nextId("v"), content: item.content, size: item.size, modified_at: item.modified_at, modified_by: item.modified_by });
          item.content = file.bytes;
          item.size = file.bytes.length;
          item.modified_at = this.ago(0);
          item.modified_by = this.me.name;
          this.changed("items", item.drive_id, item.id);
          return ok(this.view(item));
        }
        return notFound("route");
      case "text": {
        const text = this.textOf(item);
        if (text === null) return fail(415, "drive_not_text", "this file is not text");
        return ok({ item_id: item.id, text, truncated: false, size: item.size, mime_type: item.mime_type });
      }
      case "link": {
        const token = `${item.id}~${this.nextId("dl")}`;
        return ok({ url: `/api/v1/drive/dl/${encodeURIComponent(token)}`, expires_at: new Date(this.now() + 300_000).toISOString() }, 201);
      }
      case "preview":
        if (!item.preview) return notFound("preview");
        return { status: 200, bytes: item.preview === "image" ? item.content : item.preview === "sheet" ? sheetPreview() : pagePreview(item.name.replace(/\.[^.]+$/, "")), contentType: "image/svg+xml" };
      case "shares":
        return this.sharesRoute(method, item, subId, input);
      case "links":
        return this.linksRoute(method, item, subId, input);
      case "versions":
        return this.versionsRoute(method, item, subId, last);
      case "comments":
        return this.commentsRoute(method, item, subId, input);
      default:
        return notFound("route");
    }
    if (method === "GET") return ok(this.view(item));
    if (method === "PATCH") {
      if (!this.canEdit(item)) return fail(403, "drive_denied", "you can only view this item");
      if (input.name !== undefined) {
        const problem = this.nameProblem(input.name);
        if (problem) return problem;
      }
      const name = input.name !== undefined ? String(input.name) : item.name;
      const parentId = typeof input.parent_id === "string" ? input.parent_id : item.parent_id;
      const parent = parentId ? this.visible(parentId) : undefined;
      if (!parent || parent.kind !== "folder") return notFound("folder");
      if (parent.drive_id !== item.drive_id) return fail(409, "drive_cross_drive_move", "moving between drives is not possible; copy, then delete");
      if (this.subtree(item.id).some((one) => one.id === parent.id)) return fail(400, "invalid_request", "a folder cannot go into itself");
      if (this.nameTaken(parent.id, name, item.id)) return fail(409, "already_exists", `there is already something called ${name} there`, { name: "That name is taken here." });
      item.name = name;
      item.parent_id = parent.id;
      item.modified_at = this.ago(0);
      this.changed("items", item.drive_id, item.id);
      return ok(this.view(item));
    }
    if (method === "DELETE") return this.deleteItem(item);
    return notFound("route");
  }

  private copy(item: Stored, input: Record<string, unknown>): MockReply {
    const parent = typeof input.parent_id === "string" ? this.visible(input.parent_id) : undefined;
    if (!parent || parent.kind !== "folder") return notFound("folder");
    if (!this.canEdit(parent)) return fail(403, "drive_denied", "you can only view that folder");
    const name = typeof input.name === "string" ? input.name : item.name;
    const problem = this.nameProblem(name);
    if (problem) return problem;
    if (this.nameTaken(parent.id, name)) return fail(409, "already_exists", `there is already something called ${name} there`, { name: "That name is taken there." });
    const clone = (from: Stored, to: string, as: string): Stored => {
      const copy: Stored = { ...from, id: this.nextId("it"), drive_id: parent.drive_id, parent_id: to, name: as, modified_at: this.ago(0), modified_by: this.me.name, versions: [] };
      this.items.set(copy.id, copy);
      for (const child of this.children(from.id)) clone(child, copy.id, child.name);
      return copy;
    };
    const made = clone(item, parent.id, name);
    this.changed("items", parent.drive_id, made.id);
    return ok(this.view(made), 201);
  }

  private deleteItem(item: Stored): MockReply {
    const handover = this.handoverOf(item.id);
    if (handover) return this.removeHandover(handover.id);
    if (!this.canEdit(item)) return fail(403, "drive_denied", "you can only view this item");
    const parent = item.parent_id;
    this.moveToTrash(item.id);
    const above = parent ? this.handoverOf(parent) : undefined;
    if (above && parent && this.children(parent).length === 0) this.removeHandover(above.id);
    this.changed("items", item.drive_id, item.id);
    return none();
  }

  private removeHandover(id: string): MockReply {
    const handover = this.handovers.find((one) => one.id === id && !one.removed_at);
    if (!handover) return notFound("hand-over");
    for (const item of this.items.values()) if (item.drive_id === handover.drive_id) this.items.delete(item.id);
    if (handover.drive_id) this.drives.delete(handover.drive_id);
    handover.removed_at = this.ago(0);
    handover.status = "removed";
    if (handover.folder_id) this.changed("items", this.personal, handover.folder_id);
    return none();
  }

  private assignHandover(id: string, receiver: string): MockReply {
    const handover = this.handovers.find((one) => one.id === id && !one.removed_at);
    if (!handover) return notFound("hand-over");
    if (handover.status !== "pending") return fail(409, "drive_handover_open", "This hand-over already has a receiver.");
    const person = this.people.find((one) => one.active && (one.id === receiver || one.email === receiver));
    if (!person || person.id === handover.leaver_id) return fail(400, "drive_receiver_invalid", "Pick an active person other than the one who was deleted.", { receiver: "Pick an active person other than the one who was deleted." });
    const drive = handover.drive_id ? this.drives.get(handover.drive_id) : undefined;
    if (!drive) return fail(502, "drive_handover_failed", "the files could not be handed over");
    const folder = this.addFolder(drive.root_id, handover.leaver_name, 0, handover.leaver_name);
    for (const item of this.items.values()) if (item.parent_id === drive.root_id && item.id !== folder.id) item.parent_id = folder.id;
    Object.assign(handover, { status: "open", receiver_id: person.id, receiver_name: person.name, folder_id: folder.id, folder_name: folder.name, reason: null });
    if (person.id === this.me.id) this.shares.set(folder.id, [{ id: this.nextId("sh"), item_id: folder.id, target: this.principal({ person_id: person.id }) as DrivePrincipal, role: "editor", expires_at: null, created_at: this.ago(0) }]);
    this.changed("items", this.personal, folder.id);
    return ok(handover);
  }

  // uploads, tus included

  private uploadRoute(method: string, id: string | undefined, head: Record<string, string>, input: Record<string, unknown>, raw: Uint8Array | undefined): MockReply {
    if (!id) {
      if (method === "GET") return ok({ items: [...this.uploads.values()].filter((one) => !one.record.done).map((one) => one.record), next_cursor: null });
      if (method !== "POST") return notFound("route");
      const problem = this.nameProblem(input.name);
      if (problem) return problem;
      const parent = typeof input.parent_id === "string" ? this.visible(input.parent_id) : this.items.get(this.resolveDrive(input.drive_id as string | undefined)?.root_id ?? "");
      if (!parent || parent.kind !== "folder") return notFound("folder");
      if (!this.canEdit(parent)) return fail(403, "drive_denied", "you can only view this folder");
      if (!input.replace && this.nameTaken(parent.id, String(input.name))) return fail(409, "already_exists", `there is already a file called ${String(input.name)} here`);
      const size = Number(input.size ?? 0);
      const quota = this.quota(parent.drive_id);
      if (quota.remaining !== null && size > quota.remaining) return fail(507, "drive_quota", "not enough space left in this drive");
      const record: DriveUpload = { id: this.nextId("up"), drive_id: parent.drive_id, parent_id: parent.id, name: String(input.name), size, offset: 0, done: false, item: null, expires_at: new Date(this.now() + 86_400_000).toISOString(), created_at: this.ago(0) };
      this.uploads.set(record.id, { record, data: [], replace: Boolean(input.replace) });
      if (size === 0) this.finishUpload(this.uploads.get(record.id) as Upload);
      return ok(record, 201);
    }
    const upload = this.uploads.get(id);
    if (!upload) return notFound("upload");
    const tusHeaders = (): Record<string, string> => ({
      "upload-offset": String(upload.record.offset),
      "upload-length": String(upload.record.size),
      "tus-resumable": "1.0.0",
      ...(upload.record.item ? { "x-drive-item-id": upload.record.item.id } : {}),
    });
    if (method === "HEAD") return { status: 200, headers: tusHeaders() };
    if (method === "GET") return ok(upload.record);
    if (method === "DELETE") {
      this.uploads.delete(id);
      return none();
    }
    if (method === "PATCH") {
      const offset = Number(head["upload-offset"]);
      if (offset !== upload.record.offset) return { ...fail(409, "drive_upload_offset", "the chunk does not start at the upload's offset"), headers: tusHeaders() };
      const chunk = raw ?? new Uint8Array();
      if (chunk.length > 8 * MIB) return fail(413, "drive_too_large", "a chunk is at most 8 MiB");
      upload.data.push(chunk);
      upload.record.offset += chunk.length;
      if (upload.record.offset >= upload.record.size) this.finishUpload(upload);
      return { status: 204, headers: tusHeaders() };
    }
    return notFound("route");
  }

  private finishUpload(upload: Upload): void {
    const bytes = new Uint8Array(upload.record.size);
    let at = 0;
    for (const chunk of upload.data) {
      bytes.set(chunk, at);
      at += chunk.length;
    }
    const existing = [...this.items.values()].find((item) => item.parent_id === upload.record.parent_id && item.name.toLowerCase() === upload.record.name.toLowerCase());
    let item: Stored;
    if (existing && upload.replace) {
      existing.versions.unshift({ id: this.nextId("v"), content: existing.content, size: existing.size, modified_at: existing.modified_at, modified_by: existing.modified_by });
      existing.content = bytes;
      existing.size = bytes.length;
      existing.modified_at = this.ago(0);
      existing.modified_by = this.me.name;
      item = existing;
    } else {
      const ext = upload.record.name.split(".").pop()?.toLowerCase() ?? "";
      const mime = ({ png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", pdf: "application/pdf", txt: "text/plain", md: "text/markdown" } as Record<string, string>)[ext] ?? "application/octet-stream";
      item = this.addFile(upload.record.parent_id, upload.record.name, mime, bytes, { minutes: 0 });
    }
    upload.record.done = true;
    upload.record.item = this.view(item);
    this.changed("items", item.drive_id, item.id);
  }

  // sharing

  private sharesRoute(method: string, item: Stored, shareId: string | undefined, input: Record<string, unknown>): MockReply {
    const list = this.shares.get(item.id) ?? [];
    if (method === "GET" && !shareId) return ok({ items: list, next_cursor: null });
    if (!this.canEdit(item)) return fail(403, "drive_denied", "you cannot share this item");
    if (method === "POST" && !shareId) {
      const target = this.target(input);
      if ("status" in target) return target;
      if (list.some((share) => share.target.kind === target.kind && share.target.id === target.id)) return fail(409, "already_exists", `${target.name} already has access`);
      const share: DriveShare = { id: this.nextId("sh"), item_id: item.id, target, role: (input.role as ShareRole) ?? "viewer", expires_at: (input.expires_at as string | null) ?? null, created_at: this.ago(0) };
      this.shares.set(item.id, [...list, share]);
      this.changed("shares", item.drive_id, item.id);
      return ok(share, 201);
    }
    const share = list.find((one) => one.id === shareId);
    if (!share) return notFound("share");
    if (method === "PATCH") {
      if (input.role) share.role = input.role as ShareRole;
      if (input.expires_at !== undefined) share.expires_at = input.expires_at as string | null;
      this.changed("shares", item.drive_id, item.id);
      return ok(share);
    }
    if (method === "DELETE") {
      this.shares.set(item.id, list.filter((one) => one.id !== share.id));
      this.changed("shares", item.drive_id, item.id);
      return none();
    }
    return notFound("route");
  }

  private linksRoute(method: string, item: Stored, linkId: string | undefined, input: Record<string, unknown>): MockReply {
    const list = this.links.get(item.id) ?? [];
    if (method === "GET" && !linkId) return ok({ items: list, next_cursor: null });
    if (!this.canEdit(item)) return fail(403, "drive_denied", "you cannot share this item");
    if ((method === "POST" || method === "PATCH") && !this.permissions.includes("drive:share_public")) return fail(403, "forbidden", "public links need drive:share_public");
    if (input.role === "upload" && item.kind !== "folder") return fail(400, "invalid_request", "upload links are for folders", { role: "Only folders take files." });
    if (method === "POST" && !linkId) {
      const link: DriveLink = { id: this.nextId("ln"), item_id: item.id, url: "", role: (input.role as LinkRole) ?? "view", has_password: Boolean(input.password), expires_at: (input.expires_at as string | null) ?? null, name: (input.name as string | null) ?? null, created_at: this.ago(0) };
      link.url = `/drive/s/${encodeURIComponent(link.id)}`;
      if (input.password) this.passwords.set(link.id, String(input.password));
      this.links.set(item.id, [...list, link]);
      this.changed("shares", item.drive_id, item.id);
      return ok(link, 201);
    }
    const link = list.find((one) => one.id === linkId);
    if (!link) return notFound("link");
    if (method === "PATCH") {
      if (input.role) link.role = input.role as LinkRole;
      if (input.expires_at !== undefined) link.expires_at = input.expires_at as string | null;
      if (input.name !== undefined) link.name = input.name as string | null;
      if (input.password !== undefined) {
        if (input.password) this.passwords.set(link.id, String(input.password));
        else this.passwords.delete(link.id);
        link.has_password = Boolean(input.password);
      }
      this.changed("shares", item.drive_id, item.id);
      return ok(link);
    }
    if (method === "DELETE") {
      this.links.set(item.id, list.filter((one) => one.id !== link.id));
      this.changed("shares", item.drive_id, item.id);
      return none();
    }
    return notFound("route");
  }

  private versionsRoute(method: string, item: Stored, versionId: string | undefined, last: string | undefined): MockReply {
    const list: DriveVersion[] = item.versions.map((version) => ({ id: version.id, item_id: item.id, size: version.size, modified_at: version.modified_at, modified_by: version.modified_by }));
    if (method === "GET" && !versionId) return ok({ items: list, next_cursor: null });
    const version = item.versions.find((one) => one.id === versionId);
    if (!version) return notFound("version");
    if (method === "GET" && last === "content") return { status: 200, bytes: version.content, contentType: item.mime_type ?? "application/octet-stream" };
    if (method === "POST" && last === "restore") {
      if (!this.canEdit(item)) return fail(403, "drive_denied", "you can only view this file");
      item.versions = item.versions.filter((one) => one.id !== version.id);
      item.versions.unshift({ id: this.nextId("v"), content: item.content, size: item.size, modified_at: item.modified_at, modified_by: item.modified_by });
      item.content = version.content;
      item.size = version.size;
      item.modified_at = this.ago(0);
      item.modified_by = this.me.name;
      this.changed("items", item.drive_id, item.id);
      return ok(this.view(item));
    }
    return notFound("route");
  }

  private commentsRoute(method: string, item: Stored, commentId: string | undefined, input: Record<string, unknown>): MockReply {
    const list = this.comments.get(item.id) ?? [];
    if (method === "GET" && !commentId) return ok({ items: list, next_cursor: null });
    const text = typeof input.body === "string" ? input.body : "";
    if ((method === "POST" || method === "PATCH") && (!text.trim() || text.length > 10_000)) return fail(400, "invalid_request", "a comment is 1 to 10 000 characters", { body: "Write 1 to 10 000 characters." });
    if (method === "POST" && !commentId) {
      const comment: DriveComment = { id: this.nextId("c"), item_id: item.id, author_id: this.me.id, author_name: this.me.name, body: text, created_at: this.ago(0), edited_at: null };
      this.comments.set(item.id, [...list, comment]);
      this.changed("comments", item.drive_id, item.id);
      return ok(comment, 201);
    }
    const comment = list.find((one) => one.id === commentId);
    if (!comment) return notFound("comment");
    if (method === "PATCH") {
      if (comment.author_id !== this.me.id) return fail(403, "forbidden", "only the author edits a comment");
      comment.body = text;
      comment.edited_at = this.ago(0);
      this.changed("comments", item.drive_id, item.id);
      return ok(comment);
    }
    if (method === "DELETE") {
      if (comment.author_id !== this.me.id && !this.permissions.includes("drive:admin")) return fail(403, "forbidden", "only the author deletes a comment");
      this.comments.set(item.id, list.filter((one) => one.id !== comment.id));
      this.changed("comments", item.drive_id, item.id);
      return none();
    }
    return notFound("route");
  }

  // trash

  private trashRoute(method: string, drive: Drive, entryId: string | undefined, last: string | undefined, input: Record<string, unknown>): MockReply {
    const list = this.trash.get(drive.id) ?? [];
    if (!entryId) {
      if (method === "GET") return ok({ items: list.map((one) => one.entry), next_cursor: null });
      if (method === "DELETE") {
        this.trash.set(drive.id, []);
        this.changed("trash", drive.id, null);
        return none();
      }
      return notFound("route");
    }
    const found = list.find((one) => one.entry.id === entryId);
    if (!found) return notFound("trash entry");
    if (method === "DELETE" && !last) {
      this.trash.set(drive.id, list.filter((one) => one !== found));
      this.changed("trash", drive.id, null);
      return none();
    }
    if (method === "POST" && last === "restore") {
      const top = found.items[0] as Stored;
      const parentPath = found.entry.original_path.slice(0, found.entry.original_path.lastIndexOf("/")) || "/";
      const byPath = [...this.items.values()].find((item) => item.drive_id === drive.id && item.kind === "folder" && this.pathOf(item) === parentPath);
      const parentId = typeof input.parent_id === "string" ? input.parent_id : (byPath?.id ?? drive.root_id);
      const name = typeof input.name === "string" ? input.name : top.name;
      if (this.nameTaken(parentId, name)) return fail(409, "already_exists", `there is already something called ${name} there`, { name: "That name is taken there." });
      for (const one of found.items) this.items.set(one.id, one);
      top.parent_id = parentId;
      top.name = name;
      this.trash.set(drive.id, list.filter((one) => one !== found));
      this.changed("trash", drive.id, top.id);
      return ok(this.view(top));
    }
    return notFound("route");
  }

  // search, download, public links

  private search(query: Record<string, string>): MockReply {
    const q = (query.q ?? "").trim().toLowerCase();
    if (!q) return ok({ items: [], next_cursor: null });
    const content = query.content !== "false";
    const hits = [...this.items.values()]
      .filter((item) => item.parent_id !== null && this.access(item) && (!query.drive_id || item.drive_id === this.resolveDrive(query.drive_id)?.id))
      .flatMap((item): { item: DriveItem; snippet: string | null }[] => {
        if (item.name.toLowerCase().includes(q)) return [{ item: this.view(item), snippet: null }];
        const text = content ? this.textOf(item) : null;
        const at = text?.toLowerCase().indexOf(q) ?? -1;
        if (text && at >= 0) return [{ item: this.view(item), snippet: text.slice(Math.max(0, at - 30), at + q.length + 40).replace(/\s+/g, " ").trim() }];
        return [];
      });
    return ok({ items: hits, next_cursor: null });
  }

  private download(token: string): MockReply {
    const item = this.items.get(token.split("~")[0] ?? "");
    if (!item) return fail(410, "drive_link_expired", "this download link expired");
    return { status: 200, bytes: item.content, contentType: item.mime_type ?? "application/octet-stream", headers: { "content-disposition": `attachment; filename="${item.name}"` } };
  }

  private async publicRoute(method: string, token: string, sub: string | undefined, query: Record<string, string>, head: Record<string, string>, raw: Uint8Array | undefined, type: string): Promise<MockReply> {
    const link = [...this.links.values()].flat().find((one) => one.id === token);
    if (!link || (link.expires_at && Date.parse(link.expires_at) < this.now())) return fail(410, "drive_link_expired", "this link expired or was turned off");
    const password = this.passwords.get(link.id);
    if (password && (head["x-drive-password"] ?? query.password) !== password) return fail(401, "drive_password_required", "this link needs its password");
    const root = this.items.get(link.item_id);
    if (!root) return fail(410, "drive_link_expired", "this link expired or was turned off");
    let at: Stored = root;
    for (const name of (query.path ?? "").split("/").filter(Boolean)) {
      const next = this.children(at.id).find((child) => child.name === name);
      if (!next) return notFound();
      at = next;
    }
    if (sub === "content") return { status: 200, bytes: at.content, contentType: at.mime_type ?? "application/octet-stream" };
    if (sub === "files" && method === "POST") {
      if (root.kind !== "folder" || link.role === "view") return fail(403, "drive_denied", "this link does not take files");
      const { file } = await multipart(raw, type);
      if (!file) return fail(400, "invalid_request", "no file");
      const name = this.nameTaken(root.id, file.name) ? `${Date.now()} ${file.name}` : file.name;
      this.addFile(root.id, name, file.type || null, file.bytes, { minutes: 0, by: "Someone with the link" });
      this.changed("items", root.drive_id, root.id);
      return ok({ name }, 201);
    }
    const base = query.path ?? "";
    const items = link.role === "upload" ? [] : this.children(at.id).map((child) => ({ name: child.name, kind: child.kind, size: this.sizeOf(child), mime_type: child.mime_type, modified_at: child.modified_at, path: `${base}/${child.name}` }));
    return ok({ name: at.name, kind: at.kind, role: link.role, expires_at: link.expires_at, items });
  }

  // sync apps and admin

  private readonly tokens: { id: string; label: string | null; created_at: string; expires_at: string }[] = [];

  private appTokens(method: string, id: string | undefined, input: Record<string, unknown>): MockReply {
    if (method === "GET") return ok({ items: this.tokens.map((one) => ({ ...one, token: null })), next_cursor: null });
    if (method === "POST") {
      const days = Number(input.expires_in_days ?? 30);
      const made = { id: this.nextId("tk"), label: (input.label as string | null) ?? null, created_at: this.ago(0), expires_at: new Date(this.now() + days * 86_400_000).toISOString() };
      this.tokens.push(made);
      return ok({ ...made, token: "sample-app-token-0000" }, 201);
    }
    if (method === "DELETE" && id) {
      const at = this.tokens.findIndex((one) => one.id === id);
      if (at < 0) return notFound("app token");
      this.tokens.splice(at, 1);
      return none();
    }
    return notFound("route");
  }

  /** What `admin_status` answers; tests may change it. */
  status = { phase: "installed" as "absent" | "installing" | "installed" | "failed", enabled: true, busy: false, message: null as string | null, default_quota: 10 * GIB as number | null, size_gib: 100, storage_class: null as string | null, backup_dir: null as string | null };
  readonly quotas = new Map<string, number | null>();

  private statusView() {
    const ready = this.status.phase === "installed" && this.status.enabled && this.mode === "on";
    return {
      phase: this.status.phase,
      enabled: this.status.enabled,
      ready,
      busy: this.status.busy,
      message: this.status.message,
      image: "opencloudeu/opencloud:9.1.2",
      sync_url: this.status.phase === "installed" ? "https://files.example.org" : null,
      storage: { storage_class: this.status.storage_class, size_gib: this.status.size_gib, used: 7.4 * GIB, free: 92.6 * GIB },
      people: this.people.filter((person) => person.active).length,
      default_quota: this.status.default_quota,
    };
  }

  private adminRoute(method: string, action: string | undefined, input: Record<string, unknown>): MockReply {
    if (!this.permissions.includes("drive:admin") && !this.roles.includes("admin")) return fail(403, "forbidden", "this needs drive:admin");
    if (method === "GET" && action === "status") return ok(this.statusView());
    if (method === "GET" && action === "settings") return ok({ default_quota: this.status.default_quota, storage_class: this.status.storage_class, size_gib: this.status.size_gib, backup_dir: this.status.backup_dir });
    if (method === "PATCH" && action === "settings") {
      if (input.default_quota !== undefined) this.status.default_quota = input.default_quota as number | null;
      if (input.size_gib !== undefined) this.status.size_gib = Number(input.size_gib);
      if (input.storage_class !== undefined) this.status.storage_class = input.storage_class as string | null;
      if (input.backup_dir !== undefined) this.status.backup_dir = input.backup_dir as string | null;
      return ok({ default_quota: this.status.default_quota, storage_class: this.status.storage_class, size_gib: this.status.size_gib, backup_dir: this.status.backup_dir });
    }
    if (method !== "POST") return notFound("route");
    switch (action) {
      case "install":
        if (this.status.phase === "installed") return fail(409, "already_exists", "Drive is installed");
        this.status.phase = "installed";
        this.mode = "on";
        if (typeof input.size_gib === "number") this.status.size_gib = input.size_gib;
        return ok(this.statusView(), 202);
      case "enable":
        this.status.enabled = true;
        this.mode = "on";
        return ok(this.statusView());
      case "disable":
        this.status.enabled = false;
        this.mode = "off";
        return ok(this.statusView());
      case "remove":
        this.status.phase = "absent";
        this.mode = "not_installed";
        return ok(this.statusView());
      case "purge":
        if (input.confirm !== "drive") return fail(400, "drive_confirm", "send confirm: drive");
        this.status.phase = "absent";
        this.mode = "not_installed";
        return ok(this.statusView());
      default:
        return ok(this.statusView());
    }
  }
}

/** The answer as the app's transport hands it over. */
export function toRaw(reply: MockReply): RawResponse {
  if (reply.bytes) return { status: reply.status, contentType: reply.contentType ?? "application/octet-stream", body: reply.bytes };
  const text = reply.body === undefined ? "" : JSON.stringify(reply.body);
  return { status: reply.status, contentType: "application/json", body: encoder.encode(text) };
}
