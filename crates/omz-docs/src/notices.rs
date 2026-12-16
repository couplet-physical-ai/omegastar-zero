//! Notifications the Docs module sends: comments on pages people wrote or commented on,
//! and mentions as `@name` (the part of the email before the `@`) or `@name@domain`.

use omz_core::AppState;
use omz_mentions::markup::{self, linked_people, without_linked_people};
use omz_notify::{Kind, Notification, name_of, send};
use serde_json::{Value, json};
use sqlx::PgPool;
use tracing::warn;
use uuid::Uuid;

use crate::markdown::plain_text;
use crate::model::{Comment, Page};

/// The lowercase names mentioned in `text`; an `@` inside a word, as in an email address, is no mention.
pub(crate) fn mentions(text: &str) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    let mut previous = ' ';
    for (at, character) in text.char_indices() {
        if character == '@' && !previous.is_alphanumeric() {
            let rest = text.get(at + 1..).unwrap_or_default();
            let name: String = rest
                .chars()
                .take_while(|c| c.is_alphanumeric() || "._%+-@".contains(*c))
                .collect();
            let name = name.trim_end_matches(['.', '@']).to_lowercase();
            if name.starts_with(char::is_alphanumeric) && !found.contains(&name) {
                found.push(name);
            }
        }
        previous = character;
    }
    found
}

/// People named by `names` or mentioned by id in `ids` who may read space `space`.
async fn readers_named(pool: &PgPool, space: Uuid, names: &[String], ids: &[Uuid]) -> Vec<Uuid> {
    if names.is_empty() && ids.is_empty() {
        return Vec::new();
    }
    let found = sqlx::query_scalar(
        "SELECT p.id FROM omz.people p, omz.docs_spaces s WHERE s.id = $2 \
         AND (lower(p.email) = ANY($1) OR lower(split_part(p.email, '@', 1)) = ANY($1) OR p.id = ANY($3)) \
         AND (s.visibility = 'everyone' OR s.created_by = p.id OR EXISTS \
         (SELECT 1 FROM omz.docs_space_members m WHERE m.space_id = s.id AND m.person_id = p.id))",
    )
    .bind(names)
    .bind(space)
    .bind(ids)
    .fetch_all(pool)
    .await;
    found.unwrap_or_else(|error| {
        warn!(%error, "cannot find mentioned people");
        Vec::new()
    })
}

fn page_url(page: Uuid) -> String {
    format!("/docs/pages/{page}")
}

fn mention(by: Uuid, title: String, body: &str, page: Uuid) -> Notification {
    Notification {
        actor: Some(by),
        data: json!({"page_id": page}),
        ..Notification::new(Kind::DocsMention, title, body, page_url(page))
    }
}

/// Sends `notification` to each of `people` except `by`, who caused it.
async fn tell(state: &AppState, people: &[Uuid], by: Uuid, notification: &Notification) {
    for person in people.iter().filter(|person| **person != by) {
        send(state, *person, notification.clone()).await;
    }
}

/// The `@name`s in `document` outside its person links, and the people it links.
fn page_mentions(document: &Value) -> (Vec<String>, Vec<Uuid>) {
    let names = mentions(&plain_text(&without_linked_people(document)));
    (names, linked_people(document))
}

/// Tells people newly mentioned in `page` by `by`, who saved it over the content `before`.
pub(crate) async fn page_saved(state: &AppState, by: Uuid, page: &Page, before: Option<&Value>) {
    let Ok(db) = state.db() else { return };
    let (earlier_names, earlier_ids) = before.map(page_mentions).unwrap_or_default();
    let (names, ids) = page_mentions(&page.content);
    let new_names: Vec<String> = names
        .into_iter()
        .filter(|name| !earlier_names.contains(name))
        .collect();
    let new_ids: Vec<Uuid> = ids
        .into_iter()
        .filter(|id| !earlier_ids.contains(id))
        .collect();
    let people = readers_named(db.pool(), page.space_id, &new_names, &new_ids).await;
    if people.is_empty() {
        return;
    }
    let who = name_of(state, by).await;
    let title = format!("{who} mentioned you in {}", page.title);
    tell(
        state,
        &people,
        by,
        &mention(by, title, &page.title, page.id),
    )
    .await;
}

/// Tells people mentioned in `comment`, then the page's author and earlier commenters.
pub(crate) async fn commented(state: &AppState, comment: &Comment) {
    let Ok(db) = state.db() else { return };
    let pool = db.pool();
    let page: Option<(String, Uuid, Uuid)> =
        sqlx::query_as("SELECT title, space_id, created_by FROM omz.docs_pages WHERE id = $1")
            .bind(comment.page_id)
            .fetch_optional(pool)
            .await
            .unwrap_or_default();
    let Some((title, space, author)) = page else {
        return;
    };
    let by = comment.author_id;
    let who = name_of(state, by).await;
    let names = mentions(&markup::without_mentions(&comment.body));
    let mentioned = readers_named(pool, space, &names, &markup::people(&comment.body)).await;
    let heading = format!("{who} mentioned you in a comment on {title}");
    let body = markup::plain(&comment.body);
    let notice = mention(by, heading, &body, comment.page_id);
    tell(state, &mentioned, by, &notice).await;
    let commenters: Vec<Uuid> =
        sqlx::query_scalar("SELECT DISTINCT author_id FROM omz.docs_comments WHERE page_id = $1")
            .bind(comment.page_id)
            .fetch_all(pool)
            .await
            .unwrap_or_default();
    let mut watchers: Vec<Uuid> = commenters.into_iter().chain([author]).collect();
    watchers.sort_unstable();
    watchers.dedup();
    for person in watchers {
        if person == by || mentioned.contains(&person) {
            continue;
        }
        let notification = Notification {
            actor: Some(by),
            data: json!({"page_id": comment.page_id, "comment_id": comment.id}),
            ..Notification::new(
                Kind::DocsComment,
                format!("{who} commented on {title}"),
                body.clone(),
                page_url(comment.page_id),
            )
        };
        send(state, person, notification).await;
    }
}

#[cfg(test)]
mod tests {
    use std::env;
    use std::str::FromStr;

    use axum::Router;
    use axum::body::{Body, to_bytes};
    use axum::http::Request;
    use omz_core::auth::setup_authenticator;
    use omz_core::{Actor, AppState, Config, Db};
    use serde_json::{Value, json};
    use sqlx::postgres::{PgConnectOptions, PgPool};
    use sqlx::{AssertSqlSafe, ConnectOptions};
    use tower::ServiceExt;
    use uuid::Uuid;

    use super::mentions;
    use crate::handlers;

    #[test]
    fn mentions_are_names_after_an_at_sign_that_starts_a_word() {
        let cases = [
            ("ping @mara and @Carl.", vec!["mara", "carl"]),
            (
                "(@mara@example.com) twice @mara@example.com",
                vec!["mara@example.com"],
            ),
            ("mail ada@example.com or @ or @@x", vec!["x"]),
            ("@ada_l-b+c% @ada_l-b+c%", vec!["ada_l-b+c%"]),
            ("end @x@.", vec!["x"]),
            ("", vec![]),
        ];
        for (text, expected) in cases {
            assert_eq!(mentions(text), expected, "{text}");
        }
    }

    struct Fixture {
        router: Router,
        state: AppState,
        admin: PgPool,
        name: String,
    }

    async fn fixture() -> Option<Fixture> {
        let base = env::var("OMZ_TEST_DATABASE_URL").ok()?;
        let admin = PgPool::connect(&base).await.unwrap();
        let name = format!("omz_docs_notice_{}", Uuid::now_v7().simple());
        sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {name}")))
            .execute(&admin)
            .await
            .unwrap();
        let url = PgConnectOptions::from_str(&base)
            .unwrap()
            .database(&name)
            .to_url_lossy();
        let state = AppState::new(
            Config::default(),
            vec![crate::spec(), omz_notify::spec()],
            setup_authenticator,
        )
        .unwrap();
        state
            .attach_db(Db::connect(url.as_str()).await.unwrap())
            .await
            .unwrap();
        sqlx::query("CREATE TABLE omz.people (id uuid PRIMARY KEY, email text NOT NULL, name text NOT NULL)")
            .execute(state.db().unwrap().pool())
            .await
            .unwrap();
        Some(Fixture {
            router: handlers::routes(state.clone()),
            state,
            admin,
            name,
        })
    }

    impl Fixture {
        async fn person(&self, name: &str) -> (Uuid, Actor) {
            let id = Uuid::now_v7();
            let email = format!("{}@example.com", name.to_lowercase());
            sqlx::query("INSERT INTO omz.people (id, email, name) VALUES ($1, $2, $3)")
                .bind(id)
                .bind(&email)
                .bind(name)
                .execute(self.state.db().unwrap().pool())
                .await
                .unwrap();
            let roles = vec!["docs:read".to_owned(), "docs:write".to_owned()];
            (id, Actor::User { id, email, roles })
        }

        async fn call(&self, actor: &Actor, method: &str, uri: &str, body: Value) -> Value {
            let mut request = Request::builder()
                .method(method)
                .uri(uri)
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap();
            request.extensions_mut().insert(actor.clone());
            let response = self.router.clone().oneshot(request).await.unwrap();
            assert!(
                response.status().is_success(),
                "{method} {uri}: {}",
                response.status()
            );
            let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
            serde_json::from_slice(&bytes).unwrap_or(Value::Null)
        }

        /// Creates the space `team` and the page `Plan` in it with `content`.
        async fn team_page(&self, author: &Actor, content: &str) -> Value {
            let space = json!({"key": "team", "name": "Team", "visibility": "everyone"});
            self.call(author, "POST", "/api/v1/docs/spaces", space)
                .await;
            let page = json!({"title": "Plan", "content": content});
            self.call(author, "POST", "/api/v1/docs/spaces/team/pages", page)
                .await
        }

        /// Who caused each notification so far, and its `data`.
        async fn sources(&self) -> Vec<(Option<Uuid>, Value)> {
            sqlx::query_as("SELECT actor_id, data FROM omz.notify_inbox ORDER BY id")
                .fetch_all(self.state.db().unwrap().pool())
                .await
                .unwrap()
        }

        /// Every notification so far as (person, kind, title, body, url).
        async fn inbox(&self) -> Vec<(Uuid, String, String, String, String)> {
            sqlx::query_as(
                "SELECT person_id, kind, title, body, url FROM omz.notify_inbox ORDER BY id",
            )
            .fetch_all(self.state.db().unwrap().pool())
            .await
            .unwrap()
        }

        async fn drop(self) {
            drop(self.router);
            drop(self.state);
            sqlx::query(AssertSqlSafe(format!(
                "DROP DATABASE {} WITH (FORCE)",
                self.name
            )))
            .execute(&self.admin)
            .await
            .unwrap();
        }
    }

    fn row(
        person: Uuid,
        kind: &str,
        title: &str,
        body: &str,
        url: &str,
    ) -> (Uuid, String, String, String, String) {
        (person, kind.into(), title.into(), body.into(), url.into())
    }

    #[tokio::test]
    async fn new_mentions_in_pages_reach_people_who_can_read_them() {
        let Some(fx) = fixture().await else { return };
        let (ada_id, ada) = fx.person("Ada").await;
        let (mara, _) = fx.person("Mara").await;
        let (carl, _) = fx.person("Carl").await;
        let page = fx.team_page(&ada, "Hi @mara and @ada").await;
        let url = format!("/docs/pages/{}", page["id"].as_str().unwrap());
        assert_eq!(
            fx.inbox().await,
            [row(
                mara,
                "docs.mention",
                "Ada mentioned you in Plan",
                "Plan",
                &url
            )]
        );
        let update =
            json!({"title": "Plan", "content": "Hi @mara and @carl@example.com", "version": 1});
        fx.call(
            &ada,
            "PUT",
            &format!("/api/v1/docs/pages/{}", page["id"].as_str().unwrap()),
            update,
        )
        .await;
        let rows = fx.inbox().await;
        assert_eq!(rows.len(), 2);
        assert_eq!(
            rows[1],
            row(
                carl,
                "docs.mention",
                "Ada mentioned you in Plan",
                "Plan",
                &url
            )
        );
        fx.call(
            &ada,
            "POST",
            "/api/v1/docs/spaces",
            json!({"key": "own", "name": "Own", "visibility": "members"}),
        )
        .await;
        fx.call(
            &ada,
            "POST",
            "/api/v1/docs/spaces/own/pages",
            json!({"title": "Secret", "content": "@mara"}),
        )
        .await;
        assert_eq!(fx.inbox().await.len(), 2);
        let source = (Some(ada_id), json!({"page_id": page["id"]}));
        assert_eq!(fx.sources().await, [source.clone(), source]);
        fx.drop().await;
    }

    #[tokio::test]
    async fn mentions_by_id_reach_that_person_and_not_whoever_the_label_names() {
        let Some(fx) = fixture().await else { return };
        let (_, ada) = fx.person("Ada").await;
        let (mara, _) = fx.person("Mara").await;
        let (carl, _) = fx.person("Carl").await;
        let page = fx
            .team_page(&ada, &format!("Hi [@carl](person:{mara})"))
            .await;
        let id = page["id"].as_str().unwrap();
        let url = format!("/docs/pages/{id}");
        let told = |person| {
            row(
                person,
                "docs.mention",
                "Ada mentioned you in Plan",
                "Plan",
                &url,
            )
        };
        assert_eq!(fx.inbox().await, [told(mara)]);
        let content = format!("Hi [@carl](person:{mara}), [@Carl](person:{carl})");
        let update = json!({"title": "Plan", "content": content, "version": 1});
        fx.call(&ada, "PUT", &format!("/api/v1/docs/pages/{id}"), update)
            .await;
        assert_eq!(fx.inbox().await, [told(mara), told(carl)]);
        let body = format!("@[Mara](person:{mara}) and [@carl](person:{mara}), see this");
        let comments = format!("/api/v1/docs/pages/{id}/comments");
        fx.call(&ada, "POST", &comments, json!({ "body": body }))
            .await;
        let in_comment = row(
            mara,
            "docs.mention",
            "Ada mentioned you in a comment on Plan",
            "@Mara and @carl, see this",
            &url,
        );
        assert_eq!(fx.inbox().await, [told(mara), told(carl), in_comment]);
        fx.drop().await;
    }

    #[tokio::test]
    async fn comments_reach_the_author_and_earlier_commenters() {
        let Some(fx) = fixture().await else { return };
        let (ada_id, ada) = fx.person("Ada").await;
        let (mara_id, mara) = fx.person("Mara").await;
        let (carl_id, carl) = fx.person("Carl").await;
        let page = fx.team_page(&ada, "draft").await;
        let id = page["id"].as_str().unwrap();
        let (comments, url) = (
            format!("/api/v1/docs/pages/{id}/comments"),
            format!("/docs/pages/{id}"),
        );
        fx.call(&ada, "POST", &comments, json!({"body": "my own note"}))
            .await;
        assert_eq!(fx.inbox().await, []);
        let first = fx
            .call(&mara, "POST", &comments, json!({"body": "Looks good"}))
            .await;
        assert_eq!(
            fx.inbox().await,
            [row(
                ada_id,
                "docs.comment",
                "Mara commented on Plan",
                "Looks good",
                &url
            )]
        );
        let second = fx
            .call(
                &carl,
                "POST",
                &comments,
                json!({"body": "@mara can you check?"}),
            )
            .await;
        let rows = fx.inbox().await;
        let expected = [
            row(
                mara_id,
                "docs.mention",
                "Carl mentioned you in a comment on Plan",
                "@mara can you check?",
                &url,
            ),
            row(
                ada_id,
                "docs.comment",
                "Carl commented on Plan",
                "@mara can you check?",
                &url,
            ),
        ];
        assert_eq!(rows.get(1..), Some(&expected[..]));
        assert!(rows.iter().all(|r| r.0 != carl_id));
        let page_id = page["id"].clone();
        assert_eq!(
            fx.sources().await,
            [
                (
                    Some(mara_id),
                    json!({"page_id": page_id, "comment_id": first["id"]})
                ),
                (Some(carl_id), json!({"page_id": page_id})),
                (
                    Some(carl_id),
                    json!({"page_id": page_id, "comment_id": second["id"]})
                ),
            ]
        );
        fx.drop().await;
    }
}
