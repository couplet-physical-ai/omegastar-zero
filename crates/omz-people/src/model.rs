use chrono::NaiveDate;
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
    pub created_at: chrono::DateTime<chrono::Utc>,
    pub updated_at: chrono::DateTime<chrono::Utc>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct Person {
    pub id: Uuid,
    pub email: String,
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
    pub created_at: chrono::DateTime<chrono::Utc>,
    pub updated_at: chrono::DateTime<chrono::Utc>,
}

impl Person {
    pub(crate) fn from_row(row: ProfileRow) -> Self {
        Self {
            id: row.id,
            email: row.email,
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
