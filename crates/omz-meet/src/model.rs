//! Request and answer bodies of the `meet.*` operations.

use std::net::IpAddr;

use chrono::{DateTime, Utc};
use omz_runtime::Health;
use serde::{Deserialize, Deserializer, Serialize};
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

/// Whether a room is in use, waits for its time, or is over.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum RoomStatus {
    /// No schedule, or inside it, and nobody in the call.
    Open,
    Scheduled,
    Live,
    Ended,
}

/// A meeting room.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct Room {
    pub id: Uuid,
    /// The Jitsi room name.
    pub slug: String,
    pub title: String,
    pub created_by: Uuid,
    /// Whether people without an account may join from the link, once someone signed in is in the call.
    pub guests_allowed: bool,
    pub starts_at: Option<DateTime<Utc>>,
    pub ends_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    /// The link to share, `https://<domain>/meet/<slug>`: signed-in people join as themselves, others as guests.
    /// Null while meetings are off.
    pub link: Option<String>,
    /// People in the call now; null when the meeting service cannot be asked.
    pub participants: Option<u32>,
    pub status: RoomStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct RoomPage {
    pub items: Vec<Room>,
    pub next_cursor: Option<String>,
}

/// What `status` lists.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum RoomFilter {
    Live,
    Scheduled,
    Ended,
}

#[derive(Debug, Clone, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct ListParams {
    /// Only rooms in a call now, waiting for their start, or past their end.
    pub status: Option<RoomFilter>,
    /// Page size, 1 to 200 (default 50).
    pub limit: Option<u32>,
    /// `next_cursor` of the previous page.
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct RoomCreate {
    pub title: String,
    /// The room name: 1 to 64 lowercase letters, digits, `-` and `_`. Made from the title when absent.
    pub slug: Option<String>,
    pub starts_at: Option<DateTime<Utc>>,
    pub ends_at: Option<DateTime<Utc>>,
    /// Default true.
    pub guests_allowed: Option<bool>,
    /// A chat channel to post the link to, as the caller.
    pub chat_channel: Option<String>,
    /// The topic for `chat_channel`; the title when absent.
    pub chat_topic: Option<String>,
}

/// The new room, and whether its link reached chat.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct RoomCreated {
    #[serde(flatten)]
    pub room: Room,
    /// Null without `chat_channel`.
    pub chat_posted: Option<bool>,
}

#[expect(
    clippy::option_option,
    reason = "a PATCH tells an omitted field from an explicit null"
)]
fn present<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct RoomUpdate {
    pub title: Option<String>,
    pub guests_allowed: Option<bool>,
    /// A time, or null to clear it.
    #[serde(default, deserialize_with = "present")]
    #[schema(value_type = Option<DateTime<Utc>>)]
    pub starts_at: Option<Option<DateTime<Utc>>>,
    /// A time, or null to clear it.
    #[serde(default, deserialize_with = "present")]
    #[schema(value_type = Option<DateTime<Utc>>)]
    pub ends_at: Option<Option<DateTime<Utc>>>,
}

/// A personal link into the call.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct JoinLink {
    /// Opens the call as the caller. It carries their token: do not share it.
    pub url: String,
    pub room: String,
    pub moderator: bool,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct InviteRequest {
    /// Email addresses; people with an account here get a notification.
    #[serde(default)]
    pub emails: Vec<String>,
    /// People ids to notify.
    #[serde(default)]
    pub people: Vec<Uuid>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct Invited {
    /// The link to share.
    pub link: String,
    /// People who got a notification.
    pub notified: Vec<Uuid>,
    /// Addresses with no account here: send them the link yourself.
    pub share_with: Vec<String>,
}

/// The meeting service as the runtime sees it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ServiceState {
    Missing,
    Stopped,
    Starting,
    Ready,
    /// The runtime did not answer.
    Unknown,
}

impl From<Option<Health>> for ServiceState {
    fn from(health: Option<Health>) -> Self {
        match health {
            Some(Health::Missing) => Self::Missing,
            Some(Health::Stopped) => Self::Stopped,
            Some(Health::Starting) => Self::Starting,
            Some(Health::Ready) => Self::Ready,
            None => Self::Unknown,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[expect(
    clippy::struct_excessive_bools,
    reason = "the wire shape: one flag per check, read by the app and agents"
)]
pub struct MeetStatus {
    pub enabled: bool,
    pub domain: Option<String>,
    /// `https://meet.<domain>` while on.
    pub url: Option<String>,
    pub service: ServiceState,
    /// The web app answers.
    pub web: bool,
    /// The video bridge reports healthy.
    pub bridge: bool,
    pub conferences: Option<u64>,
    pub participants: Option<u64>,
    /// The UDP port media uses; it must be open to the server.
    pub media_port: u16,
    pub turn: bool,
    #[schema(value_type = Vec<String>)]
    pub advertise_ips: Vec<IpAddr>,
    /// Firewall advice, for admins.
    pub advice: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct EnableRequest {
    /// Adds a TURN server on TCP 3478 for people on networks that block UDP.
    pub turn: Option<bool>,
    /// Addresses the bridge tells browsers to send media to, such as a cloud server's public IP.
    /// An empty list goes back to the found ones.
    #[schema(value_type = Option<Vec<String>>)]
    pub advertise_ips: Option<Vec<IpAddr>>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AuthQuery {
    pub room: String,
}
