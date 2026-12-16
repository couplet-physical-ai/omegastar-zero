//! What Meetings needs from chat: the realm's video call button and posting a meeting link as a person.

use std::collections::BTreeMap;

use axum::http::Method;
use omz_core::{AppState, Error, Result};
use uuid::Uuid;

use crate::api::authenticated_request;
use crate::storage::{self, owner_account};
use crate::zulip::send_form;

/// Zulip's `video_chat_provider` for no video calls.
const PROVIDER_NONE: u16 = 0;
/// Zulip's `video_chat_provider` for Jitsi Meet.
const PROVIDER_JITSI: u16 = 1;

/// The realm fields that point Zulip's video call button at `url`, or turn the button off.
pub(crate) fn video_call_fields(url: Option<&str>) -> Result<BTreeMap<String, String>> {
    let mut fields = BTreeMap::new();
    match url {
        Some(url) => {
            fields.insert("video_chat_provider".to_owned(), PROVIDER_JITSI.to_string());
            fields.insert("jitsi_server_url".to_owned(), serde_json::to_string(url)?);
        }
        None => {
            fields.insert("video_chat_provider".to_owned(), PROVIDER_NONE.to_string());
        }
    }
    Ok(fields)
}

/// Points Zulip's video call button at `url`, such as `https://work.example.com/meet`, which then
/// opens `<url>/<room>`; `None` turns the button off. Runs as the chat service owner.
#[cfg_attr(test, mutants::skip)]
pub async fn set_video_calls(state: &AppState, url: Option<&str>) -> Result<()> {
    let owner = owner_account(state).await?;
    let request =
        authenticated_request(state, &owner, Method::PATCH, "/api/v1/realm", None).await?;
    let (status, body) = send_form(request, &video_call_fields(url)?).await?;
    if status.is_success() {
        Ok(())
    } else {
        Err(Error::Conflict {
            code: "chat_refused",
            message: format!("Zulip refused the video call setting: {body}"),
        })
    }
}

/// Posts `content` to `channel` under `topic` as `person`, through their own chat account.
#[cfg_attr(test, mutants::skip)]
pub async fn post(
    state: &AppState,
    person: Uuid,
    channel: &str,
    topic: &str,
    content: &str,
) -> Result<()> {
    let account = storage::account(state, person).await?;
    let mut fields = BTreeMap::new();
    fields.insert("type".to_owned(), "stream".to_owned());
    fields.insert("to".to_owned(), channel.to_owned());
    fields.insert("topic".to_owned(), topic.to_owned());
    fields.insert("content".to_owned(), content.to_owned());
    let request =
        authenticated_request(state, &account, Method::POST, "/api/v1/messages", None).await?;
    let (status, body) = send_form(request, &fields).await?;
    if status.is_success() {
        Ok(())
    } else {
        Err(Error::BadRequest {
            code: "chat_post_failed",
            message: format!("cannot post to {channel}: {body}"),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::video_call_fields;

    #[test]
    fn the_video_call_button_points_at_the_redirector_or_turns_off() {
        let on = video_call_fields(Some("https://work.example.com/meet")).unwrap();
        assert_eq!(on.get("video_chat_provider").map(String::as_str), Some("1"));
        assert_eq!(
            on.get("jitsi_server_url").map(String::as_str),
            Some("\"https://work.example.com/meet\"")
        );
        let off = video_call_fields(None).unwrap();
        assert_eq!(
            off.get("video_chat_provider").map(String::as_str),
            Some("0")
        );
        assert!(!off.contains_key("jitsi_server_url"));
    }
}
