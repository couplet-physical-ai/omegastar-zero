use omz_core::{Config, settings};
use uuid::Uuid;

use super::embed::{self, Embedder, Endpoint, embed_pending, fake};
use super::fixture::{ANA, RW, TestDb, person};
use super::{SearchQuery, SearchResults, search, search_embedded};

/// Blocks pgvector the way a database without it would: the type name it creates is taken.
const NO_VECTOR: &str = "CREATE SCHEMA omz; CREATE DOMAIN omz.vector AS int";

fn query(q: &str) -> SearchQuery {
    SearchQuery {
        q: q.to_owned(),
        ..SearchQuery::default()
    }
}

fn scores(found: &SearchResults) -> Vec<(Uuid, f64)> {
    found
        .items
        .iter()
        .map(|hit| (hit.page.id, hit.score))
        .collect()
}

fn cosine(a: &[f32], b: &[f32]) -> f64 {
    f64::from(a.iter().zip(b).map(|(x, y)| x * y).sum::<f32>())
}

#[tokio::test]
async fn without_pgvector_the_migrations_apply_and_search_ranks_words_only() {
    let Some(db) = TestDb::create_with(Config::default(), NO_VECTOR).await else {
        return;
    };
    let mut conn = db.pool().acquire().await.unwrap();
    assert_eq!(embed::schema(&mut conn).await.unwrap(), None);
    let setup: bool = sqlx::query_scalar("SELECT omz.docs_vector_setup()")
        .fetch_one(&mut *conn)
        .await
        .unwrap();
    assert!(!setup);
    drop(conn);
    let eng = db.space("ENG", &[(&person(ANA), 3)]).await;
    db.page(&eng, "Release checklist", "steps before a release")
        .await;
    assert_eq!(
        embed_pending(&db.state, &Embedder::Fake, 100)
            .await
            .unwrap(),
        0
    );

    let ana = db.caller(ANA, &RW).await;
    let found = search_embedded(&db.state, &ana, &query("release"), &Embedder::Fake)
        .await
        .unwrap();
    assert!(!found.semantic);
    assert_eq!(found.items.len(), 1);
    let plain = search(&db.state, &ana, &query("release")).await.unwrap();
    assert_eq!(scores(&found), scores(&plain));
    db.close().await;
}

#[tokio::test]
async fn pages_are_embedded_once_per_content_revision() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let mut conn = db.pool().acquire().await.unwrap();
    if embed::schema(&mut conn).await.unwrap().is_none() {
        eprintln!("skipped: the test server has no pgvector");
        drop(conn);
        db.close().await;
        return;
    }
    drop(conn);
    let eng = db.space("ENG", &[(&person(ANA), 3)]).await;
    let one = db
        .page(&eng, "Release checklist", "steps before a release")
        .await;
    db.page(&eng, "Lunch", "the menu").await;
    assert_eq!(
        embed_pending(&db.state, &Embedder::Off, 100).await.unwrap(),
        0
    );
    assert_eq!(
        embed_pending(&db.state, &Embedder::Fake, 1).await.unwrap(),
        1
    );
    assert_eq!(
        embed_pending(&db.state, &Embedder::Fake, 100)
            .await
            .unwrap(),
        1
    );
    assert_eq!(
        embed_pending(&db.state, &Embedder::Fake, 100)
            .await
            .unwrap(),
        0
    );

    let stored: Vec<f32> =
        sqlx::query_scalar("SELECT embedding::real[] FROM omz.docs_pages WHERE id = $1")
            .bind(one)
            .fetch_one(&db.pool())
            .await
            .unwrap();
    let want = fake("Release checklist\nsteps before a release");
    assert!((cosine(&stored, &want) - 1.0).abs() < 1e-4);

    db.exec(&format!(
        "UPDATE omz.docs_pages SET content_rev = content_rev + 1 WHERE id = '{one}'"
    ))
    .await;
    assert_eq!(
        embed_pending(&db.state, &Embedder::Fake, 100)
            .await
            .unwrap(),
        1
    );
    assert_eq!(
        embed_pending(&db.state, &Embedder::Fake, 100)
            .await
            .unwrap(),
        0
    );
    db.close().await;
}

#[tokio::test]
async fn meaning_adds_a_cosine_term_to_word_and_typo_scores() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let mut conn = db.pool().acquire().await.unwrap();
    if embed::schema(&mut conn).await.unwrap().is_none() {
        eprintln!("skipped: the test server has no pgvector");
        drop(conn);
        db.close().await;
        return;
    }
    drop(conn);
    let eng = db.space("ENG", &[(&person(ANA), 3)]).await;
    let texts = [
        ("Release plan", "the release train plan"),
        ("Plan", "lunch menu plan"),
        ("Unembedded plan", "never embedded"),
    ];
    let mut ids = Vec::new();
    for (title, body) in texts {
        ids.push(db.page(&eng, title, body).await);
    }
    let last = ids.last().copied().unwrap();
    db.exec(&format!(
        "UPDATE omz.docs_pages SET embedded_rev = content_rev WHERE id = '{last}'"
    ))
    .await;
    assert_eq!(
        embed_pending(&db.state, &Embedder::Fake, 100)
            .await
            .unwrap(),
        2
    );

    let ana = db.caller(ANA, &RW).await;
    for q in ["release plan", "plan", "releese plan"] {
        let plain = search(&db.state, &ana, &query(q)).await.unwrap();
        assert!(!plain.semantic, "no endpoint is configured");
        let near = search_embedded(&db.state, &ana, &query(q), &Embedder::Fake)
            .await
            .unwrap();
        assert!(near.semantic, "{q}");
        assert_eq!(near.items.len(), plain.items.len(), "{q}");
        assert!(!near.items.is_empty(), "{q}");
        for (id, score) in scores(&near) {
            let (_, base) = scores(&plain)
                .into_iter()
                .find(|(other, _)| *other == id)
                .unwrap();
            let index = ids.iter().position(|page| *page == id).unwrap();
            let (title, body) = texts.get(index).copied().unwrap();
            let term = if id == last {
                0.0
            } else {
                0.3 * cosine(&fake(q), &fake(&format!("{title}\n{body}"))).max(0.0)
            };
            assert!(
                (score - base - term).abs() < 2e-6,
                "{q} {title}: {score} {base} {term}"
            );
        }
    }

    let off = SearchQuery {
        semantic: Some(false),
        ..query("plan")
    };
    let found = search_embedded(&db.state, &ana, &off, &Embedder::Fake)
        .await
        .unwrap();
    assert!(!found.semantic);
    let titles_only = SearchQuery {
        scope: super::In::Title,
        ..query("plan")
    };
    let found = search_embedded(&db.state, &ana, &titles_only, &Embedder::Fake)
        .await
        .unwrap();
    assert!(!found.semantic, "only in=all is re-ranked");
    db.close().await;
}

#[tokio::test]
async fn a_failing_endpoint_leaves_search_and_embedding_silent() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let endpoint = Endpoint {
        url: "http://127.0.0.1:9/v1/embeddings".to_owned(),
        model: "m".to_owned(),
        api_key: Some("k".to_owned()),
    };
    settings::set(&db.pool(), embed::SETTING, &endpoint)
        .await
        .unwrap();
    assert_eq!(
        Embedder::configured(&db.pool()).await.unwrap(),
        Embedder::Http(endpoint.clone())
    );
    let eng = db.space("ENG", &[(&person(ANA), 3)]).await;
    db.page(&eng, "Release checklist", "steps").await;
    let ana = db.caller(ANA, &RW).await;
    let found = search(&db.state, &ana, &query("release")).await.unwrap();
    assert!(!found.semantic);
    assert_eq!(found.items.len(), 1);
    assert_eq!(
        embed_pending(&db.state, &Embedder::Http(endpoint), 100)
            .await
            .unwrap(),
        0
    );
    let blank = Endpoint {
        url: " ".to_owned(),
        model: "m".to_owned(),
        api_key: None,
    };
    settings::set(&db.pool(), embed::SETTING, &blank)
        .await
        .unwrap();
    assert_eq!(
        Embedder::configured(&db.pool()).await.unwrap(),
        Embedder::Off
    );
    db.close().await;
}

#[tokio::test]
async fn without_pg_trgm_the_title_match_is_re_ranked_too() {
    let no_trgm = "CREATE SCHEMA omz; \
        CREATE FUNCTION omz.show_trgm(text) RETURNS text[] LANGUAGE sql IMMUTABLE AS 'SELECT ARRAY[]::text[]'";
    let Some(db) = TestDb::create_with(Config::default(), no_trgm).await else {
        return;
    };
    let mut conn = db.pool().acquire().await.unwrap();
    if embed::schema(&mut conn).await.unwrap().is_none() {
        eprintln!("skipped: the test server has no pgvector");
        drop(conn);
        db.close().await;
        return;
    }
    drop(conn);
    let eng = db.space("ENG", &[(&person(ANA), 3)]).await;
    db.page(&eng, "Onboarding guide", "").await;
    assert_eq!(
        embed_pending(&db.state, &Embedder::Fake, 100)
            .await
            .unwrap(),
        1
    );
    let ana = db.caller(ANA, &RW).await;
    let plain = search(&db.state, &ana, &query("boardin")).await.unwrap();
    let near = search_embedded(&db.state, &ana, &query("boardin"), &Embedder::Fake)
        .await
        .unwrap();
    assert_eq!(
        (plain.fuzzy.as_str(), near.fuzzy.as_str()),
        ("ilike", "ilike")
    );
    assert!(near.semantic);
    let (base, score) = (
        plain.items.first().unwrap().score,
        near.items.first().unwrap().score,
    );
    let term = 0.3 * cosine(&fake("boardin"), &fake("Onboarding guide\n")).max(0.0);
    assert!((score - base - term).abs() < 2e-6, "{score} {base} {term}");
    db.close().await;
}
