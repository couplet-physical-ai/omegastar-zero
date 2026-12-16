//! Who is in which call now, from Jicofo's REST port, and whether the bridge is healthy.

use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::time::Duration;

use serde_json::Value;

const QUICK: Duration = Duration::from_secs(3);
/// The MUC domain rooms live under.
const MUC: &str = "@muc.meet.jitsi";

/// Participants per room name, from Jicofo's `/debug?full=true`.
pub(crate) fn conferences(debug: &Value) -> BTreeMap<String, u32> {
    let Some(rooms) = debug.get("focus_manager").and_then(Value::as_object) else {
        return BTreeMap::new();
    };
    rooms
        .iter()
        .filter_map(|(jid, room)| {
            let name = jid.strip_suffix(MUC)?;
            let members = room
                .pointer("/chat_room/members")
                .and_then(Value::as_object)
                .map_or(0, |members| {
                    members
                        .keys()
                        .filter(|nick| nick.as_str() != "focus")
                        .count()
                });
            Some((name.to_owned(), u32::try_from(members).unwrap_or(u32::MAX)))
        })
        .collect()
}

/// The JSON at `http://<addr><path>`, when it answers 200 in time.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn fetch(http: &reqwest::Client, addr: SocketAddr, path: &str) -> Option<Value> {
    let response = http
        .get(format!("http://{addr}{path}"))
        .timeout(QUICK)
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    response.json().await.ok()
}

/// Whether `http://<addr><path>` answers 200 in time.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn answers(http: &reqwest::Client, addr: SocketAddr, path: &str) -> bool {
    http.get(format!("http://{addr}{path}"))
        .timeout(QUICK)
        .send()
        .await
        .is_ok_and(|response| response.status().is_success())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::conferences;

    #[test]
    fn conferences_count_members_without_the_focus() {
        let debug = json!({"focus_manager": {
            "weekly-ops@muc.meet.jitsi": {"chat_room": {"members": {"ada": {}, "focus": {}, "bob": {}}}},
            "123456789012345@muc.meet.jitsi": {"chat_room": {"members": {}}},
            "starting@muc.meet.jitsi": 0,
            "odd@elsewhere": {"chat_room": {"members": {"x": {}}}}
        }});
        let rooms = conferences(&debug);
        assert_eq!(rooms.get("weekly-ops"), Some(&2));
        assert_eq!(rooms.get("123456789012345"), Some(&0));
        assert_eq!(rooms.get("starting"), Some(&0));
        assert!(!rooms.contains_key("odd@elsewhere"));
        assert_eq!(rooms.len(), 3);
        assert!(conferences(&json!({})).is_empty());
    }
}
