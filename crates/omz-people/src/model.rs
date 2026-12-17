use std::fmt;
use std::iter;

use chrono::{DateTime, NaiveDate, Utc};
use omz_core::PersonRef;
use omz_core::config::Secret;
use serde::{Deserialize, Serialize};
use sqlx::FromRow;
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

#[derive(Debug, Clone, FromRow)]
pub(crate) struct ProfileRow {
    pub id: Uuid,
    pub email: String,
    pub name: String,
    pub title: Option<String>,
    pub department_id: Option<Uuid>,
    pub manager_id: Option<Uuid>,
    pub phone: Option<String>,
    pub location: Option<String>,
    pub timezone: Option<String>,
    pub pronouns: Option<String>,
    pub bio: Option<String>,
    pub status_text: Option<String>,
    pub status_emoji: Option<String>,
    pub start_date: Option<NaiveDate>,
    pub provisioning_status: String,
    pub active: bool,
    pub joined_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct Person {
    pub id: Uuid,
    /// The primary email: sign-in, notifications and every bundled service use it.
    pub email: String,
    /// Other emails that also sign in and find the person, lowercased, in order.
    pub secondary_emails: Vec<String>,
    pub name: String,
    pub title: Option<String>,
    pub department_id: Option<Uuid>,
    pub team_ids: Vec<Uuid>,
    pub manager_id: Option<Uuid>,
    pub phone: Option<String>,
    pub location: Option<String>,
    pub timezone: Option<String>,
    pub pronouns: Option<String>,
    pub bio: Option<String>,
    pub status_text: Option<String>,
    pub status_emoji: Option<String>,
    pub start_date: Option<NaiveDate>,
    pub provisioning_status: String,
    pub active: bool,
    /// When the person first set their password through an invite, or was added with one; `null` while invited.
    pub joined_at: Option<DateTime<Utc>>,
    /// The invite link waiting for the person, while they have not joined.
    pub invite: Option<InviteStatus>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl Person {
    pub(crate) fn from_row(row: ProfileRow) -> Self {
        Self {
            id: row.id,
            email: row.email,
            secondary_emails: Vec::new(),
            name: row.name,
            title: row.title,
            department_id: row.department_id,
            team_ids: Vec::new(),
            manager_id: row.manager_id,
            phone: row.phone,
            location: row.location,
            timezone: row.timezone,
            pronouns: row.pronouns,
            bio: row.bio,
            status_text: row.status_text,
            status_emoji: row.status_emoji,
            start_date: row.start_date,
            provisioning_status: row.provisioning_status,
            active: row.active,
            joined_at: row.joined_at,
            invite: None,
            created_at: row.created_at,
            updated_at: row.updated_at,
        }
    }

    pub(crate) fn reference(&self) -> PersonRef {
        PersonRef {
            id: self.id,
            email: self.email.clone(),
            name: self.name.clone(),
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum PasswordKind {
    Permanent,
    Temporary,
}

#[derive(Debug, Clone)]
pub struct NewPerson {
    pub name: String,
    pub email: String,
    pub password: Option<Secret>,
    pub password_kind: PasswordKind,
    pub roles: Vec<String>,
    pub title: Option<String>,
    /// A department by name; ignored when `department_id` is set.
    pub department: Option<String>,
    /// A department by id; wins over `department`.
    pub department_id: Option<Uuid>,
    pub team_ids: Vec<Uuid>,
    pub manager_id: Option<Uuid>,
}

#[derive(Debug, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct ListParams {
    pub q: Option<String>,
    pub team_id: Option<Uuid>,
    pub department_id: Option<Uuid>,
    pub manager_id: Option<Uuid>,
    pub active: Option<bool>,
    pub limit: Option<u32>,
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct CreatePerson {
    pub name: String,
    pub email: String,
    pub password: Option<String>,
    #[serde(default)]
    pub roles: Vec<String>,
    /// Job title. Blank means none.
    pub title: Option<String>,
    /// Department by name, as listed by `people.departments_list`. Blank means none.
    pub department: Option<String>,
    /// Department by id, as editing a person takes it. Wins over `department` when both are sent.
    pub department_id: Option<Uuid>,
    #[serde(default)]
    pub team_ids: Vec<Uuid>,
    pub manager_id: Option<Uuid>,
    /// How the invite link is made when no `password` is given; the answer then carries the link.
    pub invite: Option<InviteOptions>,
}

/// An optional text field that is blank or only whitespace counts as not given.
pub(crate) fn non_blank(value: Option<String>) -> Option<String> {
    value.filter(|text| !text.trim().is_empty())
}

impl From<CreatePerson> for NewPerson {
    fn from(value: CreatePerson) -> Self {
        let department = match value.department_id {
            Some(_) => None,
            None => non_blank(value.department),
        };
        Self {
            name: value.name,
            email: value.email,
            password: value.password.map(Secret::new),
            password_kind: PasswordKind::Permanent,
            roles: value.roles,
            title: non_blank(value.title),
            department,
            department_id: value.department_id,
            team_ids: value.team_ids,
            manager_id: value.manager_id,
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct UpdatePerson {
    pub name: Option<String>,
    pub title: Option<String>,
    #[serde(default, deserialize_with = "deserialize_nullable")]
    pub department_id: Option<Option<Uuid>>,
    #[serde(default, deserialize_with = "deserialize_nullable")]
    pub manager_id: Option<Option<Uuid>>,
    pub phone: Option<String>,
    pub location: Option<String>,
    pub timezone: Option<String>,
    pub pronouns: Option<String>,
    pub bio: Option<String>,
    pub status_text: Option<String>,
    pub status_emoji: Option<String>,
    pub start_date: Option<NaiveDate>,
}

#[expect(
    clippy::option_option,
    reason = "PATCH distinguishes omitted fields from explicit null"
)]
fn deserialize_nullable<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct DepartmentWrite {
    pub name: String,
    pub description: Option<String>,
    pub lead_id: Option<Uuid>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct TeamWrite {
    pub name: String,
    pub description: Option<String>,
    pub lead_id: Option<Uuid>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct GroupMetadataUpdate {
    pub description: String,
    pub lead_id: Option<Uuid>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct PersonPage {
    pub items: Vec<Person>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, ToSchema)]
pub struct PhotoUploadForm {
    #[schema(value_type = String, format = Binary)]
    pub file: String,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct GroupSummary {
    pub id: Uuid,
    pub name: String,
    pub description: Option<String>,
    pub lead_id: Option<Uuid>,
}

/// Every team or department in one page: `next_cursor` is always null.
#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct GroupPage {
    pub items: Vec<GroupSummary>,
    pub next_cursor: Option<String>,
}

impl GroupPage {
    pub(crate) fn all(items: Vec<GroupSummary>) -> Self {
        Self {
            items,
            next_cursor: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct TeamMembers {
    pub team_id: Uuid,
    pub items: Vec<Person>,
    pub next_cursor: Option<String>,
}

/// The roots of the org chart; the whole tree comes in one answer.
#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct OrgChart {
    pub items: Vec<OrgNode>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct OrgNode {
    pub person: Person,
    #[schema(no_recursion)]
    pub reports: Vec<OrgNode>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct PhotoMetadata {
    pub id: Uuid,
    pub content_type: String,
    pub version: i32,
}

/// Whether a waiting invite link still works.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum InviteState {
    Open,
    Expired,
}

/// The latest invite link of a person who has not joined, without the link itself.
#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct InviteStatus {
    pub id: Uuid,
    pub state: InviteState,
    pub email_editable: bool,
    pub created_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
}

/// How an invite link is made.
#[derive(Debug, Clone, Default, Deserialize, ToSchema, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub struct InviteOptions {
    /// Days the link works, 1 to 30; 7 when left out.
    pub expires_in_days: Option<u32>,
    /// Whether the person may change the email on the invite page; false when left out.
    pub email_editable: Option<bool>,
}

/// A new invite link. The link is shown only here; the server keeps a hash of its token.
#[derive(Clone, Serialize, ToSchema)]
pub struct IssuedInvite {
    pub id: Uuid,
    /// `https://<server>/join/<token>`: one link that signs the person in once.
    pub url: String,
    pub email_editable: bool,
    pub expires_at: DateTime<Utc>,
}

impl fmt::Debug for IssuedInvite {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("IssuedInvite")
            .field("id", &self.id)
            .field("expires_at", &self.expires_at)
            .finish_non_exhaustive()
    }
}

/// A created person, with the invite link when they were added without a password.
#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct CreatedPerson {
    #[serde(flatten)]
    pub person: Person,
    pub invite_link: Option<IssuedInvite>,
}

/// One of a person's emails.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct PersonEmail {
    pub email: String,
    /// The one email used for notifications, the ERP, Sign and the bundled services.
    pub primary: bool,
}

/// Every email of a person, the primary one first; `next_cursor` is always null.
#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct PersonEmails {
    pub items: Vec<PersonEmail>,
    pub next_cursor: Option<String>,
}

impl PersonEmails {
    pub(crate) fn of(person: &Person) -> Self {
        let primary = PersonEmail {
            email: person.email.clone(),
            primary: true,
        };
        let others = person.secondary_emails.iter().map(|email| PersonEmail {
            email: email.clone(),
            primary: false,
        });
        Self {
            items: iter::once(primary).chain(others).collect(),
            next_cursor: None,
        }
    }
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct EmailWrite {
    pub email: String,
}

/// The token from an invite link, `/join/<token>`.
#[derive(Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct InviteToken {
    #[schema(value_type = String)]
    pub token: Secret,
}

impl fmt::Debug for InviteToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("InviteToken(***)")
    }
}

/// What the invite page shows. `password` is the link's one-time password, for a hidden field.
#[derive(Clone, Serialize, ToSchema)]
pub struct InviteView {
    pub name: String,
    pub email: String,
    pub email_editable: bool,
    pub expires_at: DateTime<Utc>,
    /// The host people open the server at, such as `work.example.com`.
    pub server: String,
    /// Who made the link, when known.
    pub invited_by: Option<String>,
    pub password: String,
}

impl fmt::Debug for InviteView {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("InviteView")
            .field("email", &self.email)
            .field("expires_at", &self.expires_at)
            .finish_non_exhaustive()
    }
}

/// Accepting an invite. Without `new_password` the answer is 403 `password_change_required`.
#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct AcceptInvite {
    #[schema(value_type = String)]
    pub token: Secret,
    /// The one-time password from `people.invite_open`.
    #[schema(value_type = String)]
    pub password: Secret,
    /// A different email, when the invite lets the person change it.
    pub email: Option<String>,
    /// The person's own password.
    #[schema(value_type = Option<String>)]
    pub new_password: Option<Secret>,
}

#[cfg(test)]
mod tests {
    #[test]
    fn openapi_schema_serializes_recursive_org_nodes() {
        let openapi = (crate::spec().openapi)();
        let serialized = serde_json::to_string(&openapi).expect("OpenAPI serializes");
        assert!(serialized.contains("OrgNode"));
    }

    #[test]
    fn people_added_with_a_password_can_sign_in_with_it() {
        let request: super::CreatePerson = serde_json::from_value(serde_json::json!({
            "name": "Ada Example",
            "email": "ada@example.com",
            "password": "correct-horse-42"
        }))
        .expect("valid request");
        let person = super::NewPerson::from(request);
        assert!(matches!(
            person.password_kind,
            super::PasswordKind::Permanent
        ));
    }

    fn create(body: serde_json::Value) -> super::NewPerson {
        let request: super::CreatePerson = serde_json::from_value(body).expect("valid request");
        super::NewPerson::from(request)
    }

    #[test]
    fn a_blank_department_or_title_means_none() {
        for blank in ["", "   ", "\t\n"] {
            let person = create(serde_json::json!({
                "name": "Ada Example",
                "email": "ada@example.com",
                "title": blank,
                "department": blank,
            }));
            assert_eq!(person.department, None);
            assert_eq!(person.department_id, None);
            assert_eq!(person.title, None);
        }
        let person = create(serde_json::json!({
            "name": "Ada Example",
            "email": "ada@example.com",
            "title": "Engineer",
            "department": "Research",
        }));
        assert_eq!(person.department.as_deref(), Some("Research"));
        assert_eq!(person.title.as_deref(), Some("Engineer"));
    }

    #[test]
    fn department_id_is_accepted_on_create_and_wins_over_a_name() {
        let id = uuid::Uuid::now_v7();
        let by_id = create(serde_json::json!({
            "name": "Ada Example",
            "email": "ada@example.com",
            "department_id": id,
        }));
        assert_eq!(by_id.department_id, Some(id));
        assert_eq!(by_id.department, None);
        let both = create(serde_json::json!({
            "name": "Ada Example",
            "email": "ada@example.com",
            "department": "Research",
            "department_id": id,
        }));
        assert_eq!(both.department_id, Some(id));
        assert_eq!(both.department, None);
    }
}
