use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

/// What a notification is about. Each kind maps to one preference switch.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub enum Kind {
    #[serde(rename = "chat.direct")]
    ChatDirect,
    #[serde(rename = "chat.mention")]
    ChatMention,
    #[serde(rename = "chat.followed")]
    ChatFollowed,
    /// A connection request waits for your approval.
    #[serde(rename = "connections.request")]
    ConnectionRequest,
    #[serde(rename = "connections.approved")]
    ConnectionApproved,
    #[serde(rename = "connections.denied")]
    ConnectionDenied,
    /// Someone waits for an admin to give them Shared access.
    #[serde(rename = "passwords.waiting")]
    PasswordsWaiting,
    #[serde(rename = "passwords.shared")]
    PasswordsShared,
    #[serde(rename = "docs.comment")]
    DocsComment,
    #[serde(rename = "docs.mention")]
    DocsMention,
    #[serde(rename = "docs.share")]
    DocsShare,
    #[serde(rename = "docs.access_request")]
    DocsAccessRequest,
    #[serde(rename = "docs.watch")]
    DocsWatch,
    #[serde(rename = "access.role")]
    AccessRole,
    #[serde(rename = "notify.test")]
    Test,
    /// A new server release, or how an update ended; admins only.
    #[serde(rename = "server.update")]
    ServerUpdate,
    /// From a service module, through `notify.send`.
    #[serde(rename = "module")]
    Module,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ChatDirect => "chat.direct",
            Self::ChatMention => "chat.mention",
            Self::ChatFollowed => "chat.followed",
            Self::ConnectionRequest => "connections.request",
            Self::ConnectionApproved => "connections.approved",
            Self::ConnectionDenied => "connections.denied",
            Self::PasswordsWaiting => "passwords.waiting",
            Self::PasswordsShared => "passwords.shared",
            Self::DocsComment => "docs.comment",
            Self::DocsMention => "docs.mention",
            Self::DocsShare => "docs.share",
            Self::DocsAccessRequest => "docs.access_request",
            Self::DocsWatch => "docs.watch",
            Self::AccessRole => "access.role",
            Self::Test => "notify.test",
            Self::ServerUpdate => "server.update",
            Self::Module => "module",
        }
    }

    /// The notification category the app registers actions for.
    pub fn category(self) -> Category {
        match self {
            Self::ChatDirect | Self::ChatMention | Self::ChatFollowed => Category::ChatMessage,
            Self::ConnectionRequest => Category::ConnectionRequest,
            Self::ConnectionApproved
            | Self::ConnectionDenied
            | Self::PasswordsWaiting
            | Self::PasswordsShared
            | Self::DocsComment
            | Self::DocsMention
            | Self::DocsShare
            | Self::DocsAccessRequest
            | Self::DocsWatch
            | Self::AccessRole
            | Self::Test
            | Self::ServerUpdate
            | Self::Module => Category::Generic,
        }
    }
}

/// The iOS notification category, which decides the actions a banner offers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Category {
    /// Reply inline and Mark as read.
    ChatMessage,
    /// Approve and Deny; the payload carries `omz.data.request_id`.
    ConnectionRequest,
    Generic,
}

/// Where a chat notification points, so the app can reply without opening the conversation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ChatTarget {
    Stream {
        stream_id: i64,
        topic: String,
    },
    Private {
        /// Chat addresses of the other people in the conversation.
        recipients: Vec<String>,
        /// Chat user ids of the other people in the conversation.
        user_ids: Vec<i64>,
    },
}

/// A notification for one person, as other modules hand it to [`crate::send`].
#[derive(Debug, Clone, PartialEq)]
pub struct Notification {
    pub kind: Kind,
    pub title: String,
    /// The second bold line of the banner.
    pub subtitle: Option<String>,
    pub body: String,
    /// App path the notification opens, such as `/chat/channel/12/topic/Q1%20roadmap`.
    pub url: String,
    /// The person who caused it.
    pub actor: Option<Uuid>,
    /// Groups banners on the device.
    pub thread: Option<String>,
    /// Overrides the category that follows from `kind`.
    pub category: Option<Category>,
    pub chat: Option<ChatTarget>,
    /// Extra fields for the app, sent as `omz.data`.
    pub data: Value,
}

impl Notification {
    /// A notification with only the required fields set.
    pub fn new(
        kind: Kind,
        title: impl Into<String>,
        body: impl Into<String>,
        url: impl Into<String>,
    ) -> Self {
        Self {
            kind,
            title: title.into(),
            subtitle: None,
            body: body.into(),
            url: url.into(),
            actor: None,
            thread: None,
            category: None,
            chat: None,
            data: Value::Null,
        }
    }
}

/// The person behind a notification.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PersonRef {
    pub id: Uuid,
    pub email: String,
    pub name: String,
}

/// One row of a person's notification inbox.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct InboxItem {
    pub id: Uuid,
    /// The notification kind, such as `chat.mention`.
    pub kind: String,
    pub title: String,
    pub subtitle: Option<String>,
    pub body: String,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub actor: Option<PersonRef>,
    /// Extra fields, such as `request_id` for connection requests.
    #[schema(value_type = Object)]
    pub data: Value,
    pub created_at: DateTime<Utc>,
    pub read_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum Platform {
    Ios,
}

/// Which Apple push gateway a device token belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema, Default)]
#[serde(rename_all = "snake_case")]
pub enum Environment {
    Sandbox,
    #[default]
    Production,
}

impl Environment {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Sandbox => "sandbox",
            Self::Production => "production",
        }
    }

    pub(crate) fn parse(text: &str) -> Self {
        if text == "sandbox" {
            Self::Sandbox
        } else {
            Self::Production
        }
    }
}

/// A phone that receives the person's push notifications.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Device {
    pub id: Uuid,
    pub platform: Platform,
    /// The APNs device token, hex.
    pub token: String,
    pub bundle_id: String,
    pub environment: Environment,
    pub name: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Times when pushes wait silently in the inbox.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct QuietHours {
    /// `HH:MM`, local to `tz`.
    pub start: String,
    /// `HH:MM`, local to `tz`; earlier than `start` means the window spans midnight.
    pub end: String,
    /// IANA time zone such as `Europe/Berlin`.
    pub tz: String,
}

/// Which kinds may push to the person's devices. The inbox always gets every notification.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(default, deny_unknown_fields)]
#[expect(
    clippy::struct_excessive_bools,
    reason = "the wire shape is one switch per kind, fixed by the app contract"
)]
pub struct Preferences {
    pub chat_direct: bool,
    pub chat_mention: bool,
    pub chat_followed: bool,
    pub connections: bool,
    pub docs: bool,
    pub passwords: bool,
    pub access: bool,
    /// Notifications from service modules.
    pub modules: bool,
    /// New server releases and how updates ended (admins).
    pub server: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quiet_hours: Option<QuietHours>,
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            chat_direct: true,
            chat_mention: true,
            chat_followed: true,
            connections: true,
            docs: true,
            passwords: true,
            access: true,
            modules: true,
            server: true,
            quiet_hours: None,
        }
    }
}

impl Preferences {
    /// Whether the person wants pushes of `kind`. Test notifications always push.
    pub fn allows(&self, kind: Kind) -> bool {
        match kind {
            Kind::ChatDirect => self.chat_direct,
            Kind::ChatMention => self.chat_mention,
            Kind::ChatFollowed => self.chat_followed,
            Kind::ConnectionRequest | Kind::ConnectionApproved | Kind::ConnectionDenied => {
                self.connections
            }
            Kind::PasswordsWaiting | Kind::PasswordsShared => self.passwords,
            Kind::DocsComment
            | Kind::DocsMention
            | Kind::DocsShare
            | Kind::DocsAccessRequest
            | Kind::DocsWatch => self.docs,
            Kind::AccessRole => self.access,
            Kind::Module => self.modules,
            Kind::ServerUpdate => self.server,
            Kind::Test => true,
        }
    }
}

/// Query of the inbox listing.
#[derive(Debug, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub(crate) struct InboxQuery {
    /// Only unread notifications.
    pub(crate) unread: Option<bool>,
    pub(crate) limit: Option<u32>,
    /// `next_cursor` of the previous page.
    pub(crate) cursor: Option<String>,
}
