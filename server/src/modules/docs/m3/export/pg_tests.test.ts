import { describe, expect, test } from "bun:test";

import { uuidSimple } from "../../../../core/index.ts";
import { ANA, BO, CHEN, RW, type TestDb, TestDb as Db, person, user } from "../search/fixture.ts";
import { exportPage, MAX_PAGES } from "./index.ts";
import { checkWithTools, expectRustView, readZip, RUST_ENTRY } from "./zip_check.ts";

const HIDDEN = "Secret plans";

function request(path: string, init?: RequestInit): Request {
  return new Request(`http://localhost${path}`, init);
}

async function exportOf(db: TestDb, who: string, page: string, query: string): Promise<Response> {
  return db.respond(user(who, RW), request(`/api/v1/docs/pages/${page}/export?${query}`));
}

async function text(response: Response): Promise<string> {
  return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(await response.arrayBuffer()));
}

function headerOf(response: Response, name: string): string {
  const value = response.headers.get(name);
  if (value === null) {
    throw new Error(`no ${name} header`);
  }
  return value;
}

/** The entries of a zip (`ZipArchive`): name and text, sorted. */
async function files(response: Response): Promise<[string, string][]> {
  const entries = await readZip(new Uint8Array(await response.arrayBuffer()));
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const out: [string, string][] = entries.map((e) => [e.name, decoder.decode(e.data)]);
  out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return out;
}

async function setContent(db: TestDb, page: string, json: string): Promise<void> {
  await db.exec(`UPDATE omz.docs_pages SET content_json = '${json}'::jsonb WHERE id = '${page}'`);
}

function short(id: string): string {
  return uuidSimple(id).slice(24);
}

describe("export pg", () => {
  test("single pages export as markdown html and print", async () => {
    const db = await Db.create();
    if (db === null) {
      return;
    }
    try {
      const eng = await db.space("ENG", [
        [person(ANA), 4],
        [person(BO), 1],
      ]);
      const anaOnly = await db.acl([[person(ANA), 4]]);
      const secret = await db.pageIn(eng, anaOnly, null, [HIDDEN, ""]);
      const page = await db.page(eng, "Launch Plan", "");
      await setContent(
        db,
        page,
        `{"type":"doc","content":[{"type":"paragraph","attrs":{"blockId":"para-one"},"content":[
                {"type":"text","text":"See "},
                {"type":"pageLink","attrs":{"pageId":"${secret}"}}]}]}`,
      );
      const md = await exportOf(db, BO, page, "format=markdown");
      expect(md.status).toBe(200);
      expect(headerOf(md, "content-type")).toBe("text/markdown; charset=utf-8");
      expect(headerOf(md, "content-disposition")).toBe(
        "attachment; filename=\"launch-plan.md\"; filename*=UTF-8''launch-plan.md",
      );
      expect(headerOf(md, "cache-control")).toBe("private, no-store");
      expect(headerOf(md, "x-content-type-options")).toBe("nosniff");
      expect(headerOf(md, "x-docs-export-cut")).toBe("false");
      expect(md.headers.has("content-security-policy")).toBe(false);
      const body = await text(md);
      expect(body.startsWith("# Launch Plan\n\nSee ")).toBe(true);
      expect(body.includes("b:para-one")).toBe(false);
      expect(body.includes(HIDDEN)).toBe(false);
      expect(await text(await exportOf(db, BO, page, ""))).toBe(body);
      expect(await text(await exportOf(db, ANA, page, "format=markdown"))).toContain(HIDDEN);

      const html = await exportOf(db, BO, page, "format=html");
      expect(headerOf(html, "content-type")).toBe("text/html; charset=utf-8");
      expect(headerOf(html, "content-security-policy").startsWith("sandbox;")).toBe(true);
      expect(headerOf(html, "content-disposition")).toContain("launch-plan.html");
      const htmlText = await text(html);
      expect(htmlText).toContain('<h1 class="os-export-title">Launch Plan</h1>');
      expect(htmlText.includes("@page")).toBe(false);
      const print = await exportOf(db, BO, page, "format=print");
      expect(headerOf(print, "content-disposition")).toContain("launch-plan.print.html");
      expect(await text(print)).toContain("@page{");
      expect((await exportOf(db, BO, page, "format=pdf")).status).toBe(400);

      await db.exec(
        `UPDATE omz.docs_pages SET damage = '{"blocks":[],"elements":9,"cut":"elements"}' WHERE id = '${page}'`,
      );
      const cut = await exportOf(db, BO, page, "format=markdown");
      expect(headerOf(cut, "x-docs-export-cut")).toBe("true");
      expect(await text(cut)).toContain("> **This export stops at the page limits.**");

      expect((await exportOf(db, CHEN, page, "")).status).toBe(404);
      expect((await exportOf(db, BO, secret, "")).status).toBe(404);
      const noScope = await db.respond(user(BO, []), request(`/api/v1/docs/pages/${page}/export`));
      expect(noScope.status).toBe(403);
      await db.exec(`UPDATE omz.docs_pages SET deleted_at = now(), trash_root = id WHERE id = '${page}'`);
      expect((await exportOf(db, BO, page, "")).status).toBe(404);
      const audits = (await db
        .pool()
        .unsafe("SELECT count(*) AS n FROM omz.audit_log WHERE action LIKE '%export%'")) as unknown as {
        n: number | string;
      }[];
      expect(Number(audits[0]?.n)).toBe(0);
    } finally {
      await db.close();
    }
  });

  test("a stored 1.0 exports like the number it is", async () => {
    // jsonb keeps 1.0 and 50.0 as written; the export reads them as serde did (f64), in every format and the zip.
    const db = await Db.create();
    if (db === null) {
      return;
    }
    try {
      const eng = await db.space("ENG", [[person(ANA), 4]]);
      const page = await db.page(eng, "Floats", "");
      await setContent(
        db,
        page,
        `{"type":"doc","content":[{"type":"heading","attrs":{"level":1.0,"blockId":"head-one"},
          "content":[{"type":"text","text":"Heading"}]},
          {"type":"columns","attrs":{"blockId":"cols-one"},"content":[{"type":"column","attrs":{"width":50.0},
          "content":[{"type":"paragraph","attrs":{"blockId":"para-one"},"content":[{"type":"text","text":"left"}]}]}]}]}`,
      );
      for (const query of ["format=markdown", "format=html", "format=print"]) {
        const file = await exportOf(db, ANA, page, query);
        expect(file.status).toBe(200);
        const body = await text(file);
        expect(body).toContain("Heading");
        expect(body).toContain("left");
      }
      const zip = await exportOf(db, ANA, page, "format=zip");
      expect(zip.status).toBe(200);
      const [[, body] = ["", ""]] = await files(zip);
      expect(body).toContain("left");
    } finally {
      await db.close();
    }
  });

  test("an export stops when its client is gone", async () => {
    // axum dropped the handler's future on disconnect. The request's signal stops the build when the client goes.
    const db = await Db.create();
    if (db === null) {
      return;
    }
    try {
      const eng = await db.space("ENG", [[person(ANA), 4]]);
      const root = await db.page(eng, "Root", "");
      await db.pageIn(eng, eng.acl, root, ["Child", ""]);
      const caller = await db.caller(ANA, RW);
      const gone = new AbortController();
      gone.abort();
      for (const format of ["zip", "markdown"] as const) {
        const query = { format, children: null };
        await expect(exportPage(db.state, caller, root, query, gone.signal)).rejects.toThrow();
        const done = await exportPage(db.state, caller, root, query, new AbortController().signal);
        expect(done.bytes.length).toBeGreaterThan(0);
      }
    } finally {
      await db.close();
    }
  });

  test("subtrees export as a zip without hidden branches", async () => {
    const db = await Db.create();
    if (db === null) {
      return;
    }
    try {
      const eng = await db.space("ENG", [
        [person(ANA), 4],
        [person(BO), 1],
      ]);
      const anaOnly = await db.acl([[person(ANA), 4]]);
      const root = await db.page(eng, "Root", "");
      const child = await db.pageIn(eng, eng.acl, root, ["Child", ""]);
      const hidden = await db.pageIn(eng, anaOnly, root, [HIDDEN, ""]);
      await db.pageIn(eng, eng.acl, hidden, ["Under hidden", ""]);
      const grandchild = await db.pageIn(eng, eng.acl, child, ["Grandchild", ""]);

      const zip = await exportOf(db, BO, root, "format=zip");
      expect(zip.status).toBe(200);
      expect(headerOf(zip, "content-type")).toBe("application/zip");
      expect(headerOf(zip, "content-disposition")).toContain('filename="root.zip"');
      const zipBytes = new Uint8Array(await zip.clone().arrayBuffer());
      const names = (await files(zip)).map(([name]) => name);
      const rootDir = `root-${short(root)}`;
      const childDir = `${rootDir}/child-${short(child)}`;
      expect(names.length).toBe(3);
      expect(names).toContain(`${childDir}/grandchild-${short(grandchild)}/index.md`);
      expect(names).toContain(`${childDir}/index.md`);
      expect(names).toContain(`${rootDir}/index.md`);
      // The archive itself: parents first (depth, then position), the Rust writer's headers, standard tools open it.
      const entries = await readZip(zipBytes);
      expect(entries.map((e) => e.name)).toEqual([
        `${rootDir}/index.md`,
        `${childDir}/index.md`,
        `${childDir}/grandchild-${short(grandchild)}/index.md`,
      ]);
      for (const entry of entries) {
        expect(entry).toMatchObject(RUST_ENTRY);
      }
      expect(new TextDecoder().decode(entries[0]?.data).startsWith("# Root\n")).toBe(true);
      expectRustView(checkWithTools(zipBytes), entries);

      const html = await files(await exportOf(db, BO, root, "format=html&children=true"));
      expect(html.every(([name, body]) => name.endsWith("/index.html") && body.includes("<!doctype html"))).toBe(true);
      const all = await files(await exportOf(db, ANA, root, "children=true"));
      expect(all.length).toBe(5);
      expect(all.some(([, body]) => body.startsWith(`# ${HIDDEN}`))).toBe(true);
      const one = await exportOf(db, BO, child, "children=false");
      expect((await text(one)).startsWith("# Child")).toBe(true);
    } finally {
      await db.close();
    }
  });

  test("zips stop at the page limit and on cycles", async () => {
    const db = await Db.create();
    if (db === null) {
      return;
    }
    try {
      const eng = await db.space("ENG", [[person(ANA), 4]]);
      const root = await db.page(eng, "Root", "");
      await db.exec(
        "INSERT INTO omz.docs_pages (space_id, parent_id, position, title, acl_id) " +
          `SELECT '${eng.id}', '${root}', 'b' || n, 'P' || n, '${eng.acl}' FROM generate_series(1, ${MAX_PAGES - 1}) n`,
      );
      const full = await exportOf(db, ANA, root, "format=zip");
      expect(full.status).toBe(200);
      // A large export: 500 entries, root first, every header as Rust writes it, and standard tools open it.
      const fullBytes = new Uint8Array(await full.arrayBuffer());
      const entries = await readZip(fullBytes);
      expect(entries.length).toBe(MAX_PAGES);
      expect(entries[0]?.name).toBe(`root-${short(root)}/index.md`);
      expect(entries.slice(1).every((e) => e.name.startsWith(`root-${short(root)}/p`))).toBe(true);
      for (const entry of entries) {
        expect(entry).toMatchObject(RUST_ENTRY);
      }
      expectRustView(checkWithTools(fullBytes), entries);
      await db.exec(
        "INSERT INTO omz.docs_pages (space_id, parent_id, position, title, acl_id) " +
          `VALUES ('${eng.id}', '${root}', 'c', 'One more', '${eng.acl}')`,
      );
      const big = await exportOf(db, ANA, root, "format=zip");
      expect(big.status).toBe(413);
      expect(await text(big)).toContain("docs_too_large");
      expect((await exportOf(db, ANA, root, "")).status).toBe(200);

      const a = await db.page(eng, "A", "");
      const b = await db.pageIn(eng, eng.acl, a, ["B", ""]);
      await db.exec(`UPDATE omz.docs_pages SET parent_id = '${b}' WHERE id = '${a}'`);
      const cycle = await exportOf(db, ANA, a, "format=zip");
      expect(cycle.status).toBe(500);
      expect(await text(cycle)).toContain("docs_tree_inconsistent");
    } finally {
      await db.close();
    }
  });
});
