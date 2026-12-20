import { describe, expect, test } from "bun:test";

import { Config, settings, setupAuthenticator } from "../../../../core/index.ts";
import { skipOrFail } from "../../../../core/testing.ts";

import { Embedder, type Endpoint, embedPending, fake, SETTING, schema } from "./embed.ts";
import { ANA, person, RW, TestDb } from "./fixture.ts";
import { In, search, searchEmbedded, SearchQuery, type SearchResults } from "./index.ts";

/** Blocks pgvector the way a database without it would: the type name it creates is taken. */
const NO_VECTOR = "CREATE SCHEMA omz; CREATE DOMAIN omz.vector AS int";

function query(q: string): SearchQuery {
  return { ...SearchQuery.default(), q };
}

function scores(found: SearchResults): [string, number][] {
  return found.items.map((hit) => [hit.page.id, hit.score]);
}

// `f64::from(a.iter().zip(b).map(|(x, y)| x * y).sum::<f32>())`
function cosine(a: number[], b: number[]): number {
  let sum = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    sum = Math.fround(sum + Math.fround((a[i] ?? 0) * (b[i] ?? 0)));
  }
  return sum;
}

describe("embed pg", () => {
  test("without pgvector the migrations apply and search ranks words only", async () => {
    // Never from a template that already holds pgvector (OMZ_TEST_DB_TEMPLATE): this database must lack it.
    const db = await TestDb.createAuthed(Config.default(), NO_VECTOR, setupAuthenticator, null);
    if (db === null) return;
    try {
      expect(await schema(db.pool())).toBeNull();
      const rows = (await db.pool().unsafe("SELECT omz.docs_vector_setup() AS setup")) as unknown as {
        setup: boolean;
      }[];
      expect(rows[0]!.setup).toBe(false);
      const eng = await db.space("ENG", [[person(ANA), 3]]);
      await db.page(eng, "Release checklist", "steps before a release");
      expect(await embedPending(db.state, Embedder.Fake, 100)).toBe(0);

      const ana = await db.caller(ANA, RW);
      const found = await searchEmbedded(db.state, ana, query("release"), Embedder.Fake);
      expect(found.semantic).toBe(false);
      expect(found.items.length).toBe(1);
      const plain = await search(db.state, ana, query("release"));
      expect(scores(found)).toEqual(scores(plain));
    } finally {
      await db.close();
    }
  });

  test("pages are embedded once per content revision", async () => {
    const db = await TestDb.create();
    if (db === null) return;
    try {
      if ((await schema(db.pool())) === null) {
        skipOrFail("the test server has no pgvector");
        return;
      }
      const eng = await db.space("ENG", [[person(ANA), 3]]);
      const one = await db.page(eng, "Release checklist", "steps before a release");
      await db.page(eng, "Lunch", "the menu");
      expect(await embedPending(db.state, Embedder.Off, 100)).toBe(0);
      expect(await embedPending(db.state, Embedder.Fake, 1)).toBe(1);
      expect(await embedPending(db.state, Embedder.Fake, 100)).toBe(1);
      expect(await embedPending(db.state, Embedder.Fake, 100)).toBe(0);

      const rows = (await db
        .pool()
        .unsafe("SELECT embedding::real[] AS e FROM omz.docs_pages WHERE id = $1", [one])) as unknown as {
        e: number[];
      }[];
      const stored = rows[0]!.e.map(Number);
      const want = fake("Release checklist\nsteps before a release");
      expect(Math.abs(cosine(stored, want) - 1.0)).toBeLessThan(1e-4);

      await db.exec(`UPDATE omz.docs_pages SET content_rev = content_rev + 1 WHERE id = '${one}'`);
      expect(await embedPending(db.state, Embedder.Fake, 100)).toBe(1);
      expect(await embedPending(db.state, Embedder.Fake, 100)).toBe(0);
    } finally {
      await db.close();
    }
  });

  test("meaning adds a cosine term to word and typo scores", async () => {
    const db = await TestDb.create();
    if (db === null) return;
    try {
      if ((await schema(db.pool())) === null) {
        skipOrFail("the test server has no pgvector");
        return;
      }
      const eng = await db.space("ENG", [[person(ANA), 3]]);
      const texts: [string, string][] = [
        ["Release plan", "the release train plan"],
        ["Plan", "lunch menu plan"],
        ["Unembedded plan", "never embedded"],
      ];
      const ids: string[] = [];
      for (const [title, body] of texts) ids.push(await db.page(eng, title, body));
      const last = ids.at(-1)!;
      await db.exec(`UPDATE omz.docs_pages SET embedded_rev = content_rev WHERE id = '${last}'`);
      expect(await embedPending(db.state, Embedder.Fake, 100)).toBe(2);

      const ana = await db.caller(ANA, RW);
      for (const q of ["release plan", "plan", "releese plan"]) {
        const plain = await search(db.state, ana, query(q));
        expect(plain.semantic).toBe(false); // no endpoint is configured
        const near = await searchEmbedded(db.state, ana, query(q), Embedder.Fake);
        expect(near.semantic).toBe(true);
        expect(near.items.length).toBe(plain.items.length);
        expect(near.items.length).not.toBe(0);
        for (const [id, score] of scores(near)) {
          const base = scores(plain).find(([other]) => other === id)![1];
          const index = ids.indexOf(id);
          const [title, body] = texts[index]!;
          const term = id === last ? 0.0 : 0.3 * Math.max(cosine(fake(q), fake(`${title}\n${body}`)), 0.0);
          expect(Math.abs(score - base - term)).toBeLessThan(2e-6);
        }
      }

      const off: SearchQuery = { ...query("plan"), semantic: false };
      expect((await searchEmbedded(db.state, ana, off, Embedder.Fake)).semantic).toBe(false);
      const titlesOnly: SearchQuery = { ...query("plan"), scope: In.Title };
      // only in=all is re-ranked
      expect((await searchEmbedded(db.state, ana, titlesOnly, Embedder.Fake)).semantic).toBe(false);
    } finally {
      await db.close();
    }
  });

  test("a failing endpoint leaves search and embedding silent", async () => {
    const db = await TestDb.create();
    if (db === null) return;
    try {
      const endpoint: Endpoint = { url: "http://127.0.0.1:9/v1/embeddings", model: "m", api_key: "k" };
      await settings.set(db.pool(), SETTING, endpoint);
      expect(await Embedder.configured(db.pool())).toEqual(Embedder.Http(endpoint));
      const eng = await db.space("ENG", [[person(ANA), 3]]);
      await db.page(eng, "Release checklist", "steps");
      const ana = await db.caller(ANA, RW);
      const found = await search(db.state, ana, query("release"));
      expect(found.semantic).toBe(false);
      expect(found.items.length).toBe(1);
      expect(await embedPending(db.state, Embedder.Http(endpoint), 100)).toBe(0);
      const blank: Endpoint = { url: " ", model: "m", api_key: null };
      await settings.set(db.pool(), SETTING, blank);
      expect(await Embedder.configured(db.pool())).toEqual(Embedder.Off);
    } finally {
      await db.close();
    }
  });

  test("without pg_trgm the title match is re-ranked too", async () => {
    const noTrgm =
      "CREATE SCHEMA omz; " +
      "CREATE FUNCTION omz.show_trgm(text) RETURNS text[] LANGUAGE sql IMMUTABLE AS 'SELECT ARRAY[]::text[]'";
    const db = await TestDb.createWith(Config.default(), noTrgm);
    if (db === null) return;
    try {
      if ((await schema(db.pool())) === null) {
        skipOrFail("the test server has no pgvector");
        return;
      }
      const eng = await db.space("ENG", [[person(ANA), 3]]);
      await db.page(eng, "Onboarding guide", "");
      expect(await embedPending(db.state, Embedder.Fake, 100)).toBe(1);
      const ana = await db.caller(ANA, RW);
      const plain = await search(db.state, ana, query("boardin"));
      const near = await searchEmbedded(db.state, ana, query("boardin"), Embedder.Fake);
      expect([plain.fuzzy, near.fuzzy]).toEqual(["ilike", "ilike"]);
      expect(near.semantic).toBe(true);
      const [base, score] = [plain.items[0]!.score, near.items[0]!.score];
      const term = 0.3 * Math.max(cosine(fake("boardin"), fake("Onboarding guide\n")), 0.0);
      expect(Math.abs(score - base - term)).toBeLessThan(2e-6);
    } finally {
      await db.close();
    }
  });
});
