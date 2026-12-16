use axum::http::StatusCode;
use omz_core::Config;
use serde_json::Value;

use super::fixture::{ANA, BO, CHEN, GONE, RW, TestDb, person, user};
use super::quick::quick;
use super::{In, QuickQuery, SearchQuery, Trigrams, search};

/// Blocks `pg_trgm` the way an external database without contrib would: its function name is taken.
const NO_TRGM: &str = "CREATE SCHEMA omz; \
    CREATE FUNCTION omz.show_trgm(text) RETURNS text[] LANGUAGE sql IMMUTABLE AS 'SELECT ARRAY[]::text[]'";

fn query(q: &str) -> SearchQuery {
    SearchQuery {
        q: q.to_owned(),
        ..SearchQuery::default()
    }
}

fn titles(found: &super::SearchResults) -> Vec<String> {
    found
        .items
        .iter()
        .map(|hit| hit.page.title.clone())
        .collect()
}

#[tokio::test]
async fn search_finds_only_pages_the_caller_can_view_and_ranks_titles_first() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let eng = db
        .space("ENG", &[(&person(ANA), 3), (&person(BO), 1)])
        .await;
    let ops = db.space("OPS", &[(&person(CHEN), 4)]).await;
    db.page(&eng, "Release checklist", "steps before a release")
        .await;
    db.page(&eng, "Notes", "the release train leaves on friday")
        .await;
    db.page(&ops, "Release secrets", "hidden release plan")
        .await;
    let restricted = db.acl(&[(&person(ANA), 4)]).await;
    db.page_in(&eng, restricted, None, ("Release draft", "only ana"))
        .await;

    let ana = db.caller(ANA, &RW).await;
    let found = search(&db.state, &ana, &query("release")).await.unwrap();
    assert_eq!(found.fuzzy, "trigram");
    assert_eq!(found.items.len(), 3, "{:?}", titles(&found));
    assert_eq!(found.items.last().unwrap().page.title, "Notes");
    assert_eq!(found.items.last().unwrap().matched, "body");
    let first = found.items.first().unwrap();
    assert_eq!(first.matched, "title");
    assert_eq!(first.title_highlights, vec![[0, 7]]);
    assert_eq!(first.page.space_key, "ENG");
    assert_eq!(first.page.space_name, "ENG space");
    assert_eq!(first.author.as_ref().unwrap()["name"], "Ana");
    let notes = found.items.last().unwrap();
    let snippet = notes.snippet.as_ref().unwrap();
    assert_eq!(snippet.text, "the release train leaves on friday");
    assert_eq!(snippet.highlights, vec![[4, 11]]);

    let bo = db.caller(BO, &RW).await;
    let mut seen = titles(&search(&db.state, &bo, &query("release")).await.unwrap());
    seen.sort();
    assert_eq!(seen, ["Notes", "Release checklist"]);
    let chen = db.caller(CHEN, &RW).await;
    assert_eq!(
        titles(&search(&db.state, &chen, &query("release")).await.unwrap()),
        ["Release secrets"]
    );
    let admin = db.caller(BO, &["docs:read", "admin"]).await;
    assert_eq!(
        search(&db.state, &admin, &query("release"))
            .await
            .unwrap()
            .items
            .len(),
        4
    );
    db.close().await;
}

#[tokio::test]
async fn trashed_pages_deleted_spaces_and_others_personal_spaces_never_match() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let eng = db.space("ENG", &[("everyone", 1)]).await;
    let gone = db.space("OLD", &[("everyone", 1)]).await;
    let trashed = db.page(&eng, "Budget trashed", "").await;
    db.page(&eng, "Budget live", "").await;
    db.page(&gone, "Budget old", "").await;
    let mine = db.acl(&[(&person(ANA), 4)]).await;
    sqlx::query(
        "INSERT INTO omz.docs_spaces (key, name, acl_id, kind, owner_id) VALUES ('~ana', 'Ana', $1, 'personal', $2)",
    )
    .bind(mine)
    .bind(ANA)
    .execute(&db.pool())
    .await
    .unwrap();
    db.exec(&format!(
        "UPDATE omz.docs_pages SET deleted_at = now(), trash_root = id WHERE id = '{trashed}'; \
         UPDATE omz.docs_spaces SET deleted_at = now() WHERE key = 'OLD'; \
         INSERT INTO omz.docs_pages (space_id, position, title, acl_id) \
           SELECT id, 'a', 'Budget mine', acl_id FROM omz.docs_spaces WHERE key = '~ana';"
    ))
    .await;
    let bo = db.caller(BO, &RW).await;
    assert_eq!(
        titles(&search(&db.state, &bo, &query("budget")).await.unwrap()),
        ["Budget live"]
    );
    let admin = db.caller(BO, &["docs:read", "admin"]).await;
    assert_eq!(
        titles(&search(&db.state, &admin, &query("budget")).await.unwrap()),
        ["Budget live"]
    );
    let ana = db.caller(ANA, &RW).await;
    let mut seen = titles(&search(&db.state, &ana, &query("budget")).await.unwrap());
    seen.sort();
    assert_eq!(seen, ["Budget live", "Budget mine"]);
    db.close().await;
}

#[tokio::test]
async fn filters_narrow_by_space_label_author_time_and_place() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let eng = db.space("ENG", &[("everyone", 1)]).await;
    let ops = db.space("OPS", &[("everyone", 1)]).await;
    let tagged = db.page(&eng, "Plan alpha", "").await;
    db.page(&ops, "Plan beta", "").await;
    let by_bo = db.page(&eng, "Plan gamma", "body plan").await;
    let body_only = db.page(&eng, "Other", "a plan in the body").await;
    db.exec(&format!(
        "INSERT INTO omz.docs_labels (name) VALUES ('road'); \
         INSERT INTO omz.docs_page_labels (page_id, label_id) SELECT '{tagged}', id FROM omz.docs_labels; \
         UPDATE omz.docs_pages SET created_by = '{BO}' WHERE id = '{by_bo}'; \
         UPDATE omz.docs_pages SET edited_at = now() - interval '2 days' WHERE id <> '{body_only}';"
    ))
    .await;
    let ana = db.caller(ANA, &RW).await;
    let run = |query: SearchQuery| {
        let db = &db;
        let ana = &ana;
        async move {
            let mut seen = titles(&search(&db.state, ana, &query).await.unwrap());
            seen.sort();
            seen
        }
    };
    let mut spaced = query("plan");
    spaced.space = vec!["OPS".to_owned()];
    assert_eq!(run(spaced).await, ["Plan beta"]);
    let mut labelled = query("plan");
    labelled.label = vec!["Road".to_owned()];
    assert_eq!(run(labelled).await, ["Plan alpha"]);
    let mut authored = query("plan");
    authored.author = Some("BO@example.org".to_owned());
    assert_eq!(run(authored).await, ["Plan gamma"]);
    let mut by_id = query("plan");
    by_id.author = Some(BO.to_string());
    assert_eq!(run(by_id).await, ["Plan gamma"]);
    let mut nobody = query("plan");
    nobody.author = Some(GONE.to_string());
    assert_eq!(run(nobody).await, Vec::<String>::new());
    let mut recent = query("plan");
    recent.updated_after = Some(chrono::Utc::now() - chrono::Duration::days(1));
    assert_eq!(run(recent).await, ["Other"]);
    let mut titled = query("plan");
    titled.scope = In::Title;
    assert_eq!(run(titled).await, ["Plan alpha", "Plan beta", "Plan gamma"]);
    let mut bodied = query("plan");
    bodied.scope = In::Body;
    assert_eq!(run(bodied).await, ["Other", "Plan gamma"]);
    db.close().await;
}

#[tokio::test]
async fn pages_follow_the_cursor_without_repeats() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let eng = db.space("ENG", &[("everyone", 1)]).await;
    for n in 0..7 {
        db.page(&eng, &format!("Runbook {n}"), &"runbook ".repeat(n + 1))
            .await;
    }
    let ana = db.caller(ANA, &RW).await;
    let mut cursor = None;
    let mut seen = Vec::new();
    for _ in 0..10 {
        let mut page = query("runbook");
        page.limit = Some(3);
        page.cursor = cursor;
        let found = search(&db.state, &ana, &page).await.unwrap();
        assert!(found.items.len() <= 3);
        assert!(!found.partial);
        seen.extend(found.items.iter().map(|hit| (hit.score, hit.page.id)));
        cursor = found.next_cursor;
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(seen.len(), 7);
    assert!(seen.windows(2).all(|w| w[0] > w[1]), "{seen:?}");
    db.close().await;
}

#[tokio::test]
async fn a_typo_matches_titles_only_when_no_words_match() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let eng = db.space("ENG", &[("everyone", 1)]).await;
    let hidden = db.acl(&[(&person(CHEN), 4)]).await;
    db.page(&eng, "Onboarding guide", "").await;
    db.page_in(&eng, hidden, None, ("Onboarding secrets", ""))
        .await;
    db.page(&eng, "Unrelated", "").await;
    let ana = db.caller(ANA, &RW).await;
    let found = search(&db.state, &ana, &query("onboardng")).await.unwrap();
    assert_eq!(titles(&found), ["Onboarding guide"]);
    assert_eq!(found.items.first().unwrap().matched, "title");
    assert!(
        search(&db.state, &ana, &query("\"onboardng\""))
            .await
            .unwrap()
            .items
            .is_empty()
    );
    let mut body = query("onboardng");
    body.scope = In::Body;
    assert!(
        search(&db.state, &ana, &body)
            .await
            .unwrap()
            .items
            .is_empty()
    );
    db.close().await;
}

#[tokio::test]
async fn without_pg_trgm_typos_fall_back_to_a_title_match() {
    let Some(db) = TestDb::create_with(Config::default(), NO_TRGM).await else {
        return;
    };
    let mut conn = db.pool().acquire().await.unwrap();
    assert_eq!(Trigrams::detect(&mut conn).await.unwrap(), Trigrams::Ilike);
    drop(conn);
    let eng = db.space("ENG", &[("everyone", 1)]).await;
    let hidden = db.acl(&[(&person(CHEN), 4)]).await;
    db.page(&eng, "Onboarding_guide", "").await;
    db.page(&eng, "Board games", "").await;
    db.page_in(&eng, hidden, None, ("Boarding secrets", ""))
        .await;
    let ana = db.caller(ANA, &RW).await;
    let found = search(&db.state, &ana, &query("boardi")).await.unwrap();
    assert_eq!(found.fuzzy, "ilike");
    assert_eq!(titles(&found), ["Onboarding_guide"]);
    assert_eq!(found.items.first().unwrap().matched, "title");
    assert!(
        search(&db.state, &ana, &query("o_b"))
            .await
            .unwrap()
            .items
            .is_empty()
    );
    let words = search(&db.state, &ana, &query("games")).await.unwrap();
    assert_eq!(titles(&words), ["Board games"]);
    let quick_found = quick(
        &db.state,
        &ana,
        &QuickQuery {
            q: Some("board".to_owned()),
            ..QuickQuery::default()
        },
    )
    .await
    .unwrap();
    let names: Vec<&str> = quick_found
        .items
        .iter()
        .map(|hit| hit.title.as_str())
        .collect();
    assert_eq!(names, ["Board games", "Onboarding_guide"]);
    db.close().await;
}

#[tokio::test]
async fn quick_find_puts_prefixes_first_tolerates_typos_and_masks_hidden_parents() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let eng = db.space("ENG", &[(&person(ANA), 1)]).await;
    let ops = db.space("OPS", &[(&person(ANA), 1)]).await;
    let secret = db.acl(&[(&person(CHEN), 4)]).await;
    let parent = db.page_in(&eng, secret, None, ("Secret parent", "")).await;
    let open_parent = db.page(&eng, "Handbook", "").await;
    db.page_in(&eng, eng.acl, Some(parent), ("Deploy notes", ""))
        .await;
    db.page_in(&eng, eng.acl, Some(open_parent), ("How we deploy", ""))
        .await;
    db.page(&ops, "Deploy ops", "").await;
    db.page(&eng, "Dpeloy typo target", "").await;
    let ana = db.caller(ANA, &RW).await;
    let ask = |q: &str, space: Option<&str>| QuickQuery {
        q: Some(q.to_owned()),
        space: space.map(str::to_owned),
        limit: None,
    };
    let found = quick(&db.state, &ana, &ask("deploy", None)).await.unwrap();
    let names: Vec<(&str, Option<&str>)> = found
        .items
        .iter()
        .map(|hit| (hit.title.as_str(), hit.parent_title.as_deref()))
        .collect();
    assert!(names.first().is_some_and(|n| n.0.starts_with("Deploy")));
    assert!(names.contains(&("Deploy notes", None)));
    assert!(names.contains(&("How we deploy", Some("Handbook"))));
    assert!(!names.iter().any(|n| n.0 == "Secret parent"));
    let prefix_last = names
        .iter()
        .rposition(|n| n.0.starts_with("Deploy"))
        .unwrap();
    let contains_first = names.iter().position(|n| n.0 == "How we deploy").unwrap();
    assert!(prefix_last < contains_first, "{names:?}");
    let only_ops = quick(&db.state, &ana, &ask("deploy", Some("OPS")))
        .await
        .unwrap();
    assert_eq!(only_ops.items.len(), 1);
    let typo = quick(&db.state, &ana, &ask("deploi", None)).await.unwrap();
    assert_ne!(typo.items.len(), 0);
    let blank = quick(
        &db.state,
        &ana,
        &QuickQuery {
            limit: Some(2),
            ..QuickQuery::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(blank.items.len(), 2);
    let all = quick(
        &db.state,
        &ana,
        &QuickQuery {
            limit: Some(99),
            ..QuickQuery::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(all.items.len(), 5);
    db.close().await;
}

#[tokio::test]
async fn the_routes_check_the_scope_parse_repeats_and_refuse_blank_queries() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let eng = db.space("ENG", &[("everyone", 1)]).await;
    let ops = db.space("OPS", &[("everyone", 1)]).await;
    db.page(&eng, "Plan one", "").await;
    db.page(&ops, "Plan two", "").await;
    let ana = user(ANA, &RW);
    let (status, body) = db
        .get(
            ana.clone(),
            "/api/v1/docs/search?q=plan&space=ENG&space=OPS&limit=1",
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["items"].as_array().unwrap().len(), 1);
    assert!(body["next_cursor"].is_string());
    let (status, body) = db.get(ana.clone(), "/api/v1/docs/search?q=%20").await;
    assert_eq!(
        (status.as_u16(), &body["error"]["code"]),
        (400, &Value::from("docs_bad_query"))
    );
    let (status, _) = db.get(user(ANA, &[]), "/api/v1/docs/search?q=plan").await;
    assert_eq!(status, 403);
    let (status, body) = db
        .get(ana.clone(), "/api/v1/docs/search/quick?q=plan")
        .await;
    assert_eq!(
        (status.as_u16(), body["items"].as_array().unwrap().len()),
        (200, 2)
    );
    let (status, body) = db.get(ana, "/api/v1/docs/quick?q=plan&space=OPS").await;
    assert_eq!(
        (status.as_u16(), body["items"].as_array().unwrap().len()),
        (200, 1)
    );
    let (status, _) = db
        .get(user(ANA, &[]), "/api/v1/docs/search/quick?q=plan")
        .await;
    assert_eq!(status, 403);
    db.close().await;
}

#[tokio::test]
async fn a_statement_past_its_budget_is_a_busy_search() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let mut conn = db.pool().acquire().await.unwrap();
    let timed_out = sqlx::raw_sql("SET statement_timeout = '10ms'; SELECT pg_sleep(1)")
        .execute(&mut *conn)
        .await
        .unwrap_err();
    let answer = super::busy(omz_core::Error::Db(timed_out)).body();
    assert_eq!(answer.error.code, "docs_search_busy");
    let other = sqlx::raw_sql("SELECT 1/0")
        .execute(&mut *conn)
        .await
        .unwrap_err();
    assert_ne!(
        super::busy(omz_core::Error::Db(other)).body().error.code,
        "docs_search_busy"
    );
    assert_eq!(
        super::busy(omz_core::Error::Unauthorized).status(),
        StatusCode::UNAUTHORIZED
    );
    drop(conn);
    db.close().await;
}
