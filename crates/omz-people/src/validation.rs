use omz_core::{Error, Result};

use crate::model::{CreatePerson, NewPerson, UpdatePerson, non_blank};

const MAX_NAME: usize = 200;
const MAX_EMAIL: usize = 320;

pub(crate) fn validate_new_person(person: NewPerson) -> Result<NewPerson> {
    let person = NewPerson {
        title: non_blank(person.title),
        department: non_blank(person.department),
        ..person
    };
    validate_name(&person.name)?;
    validate_email(person.email.trim())?;
    if let Some(title) = person.title.as_deref() {
        validate_text(title, 200, "invalid_title")?;
    }
    if let Some(department) = person.department.as_deref() {
        validate_group_name(department)?;
    }
    Ok(NewPerson {
        name: person.name.trim().to_owned(),
        email: person.email.trim().to_lowercase(),
        ..person
    })
}

pub(crate) fn create_request(request: CreatePerson) -> Result<NewPerson> {
    validate_new_person(request.into())
}

pub(crate) fn validate_update(update: &UpdatePerson) -> Result<()> {
    if let Some(name) = update.name.as_deref() {
        validate_name(name)?;
    }
    if let Some(title) = update.title.as_deref() {
        validate_text(title, 200, "invalid_title")?;
    }
    if let Some(phone) = update.phone.as_deref() {
        validate_text(phone, 80, "invalid_phone")?;
    }
    if let Some(location) = update.location.as_deref() {
        validate_text(location, 200, "invalid_location")?;
    }
    if let Some(timezone) = update.timezone.as_deref() {
        validate_text(timezone, 100, "invalid_timezone")?;
    }
    if let Some(pronouns) = update.pronouns.as_deref() {
        validate_text(pronouns, 60, "invalid_pronouns")?;
    }
    if let Some(bio) = update.bio.as_deref() {
        validate_text(bio, 4000, "invalid_bio")?;
    }
    if let Some(status) = update.status_text.as_deref() {
        validate_text(status, 140, "invalid_status_text")?;
    }
    if let Some(emoji) = update.status_emoji.as_deref() {
        validate_text(emoji, 32, "invalid_status_emoji")?;
    }
    if update.is_empty() {
        return Err(invalid(
            "empty_update",
            "at least one profile field is required",
        ));
    }
    Ok(())
}

impl UpdatePerson {
    pub(crate) fn only_self_fields(&self) -> bool {
        self.department_id.is_none() && self.manager_id.is_none() && self.start_date.is_none()
    }

    fn is_empty(&self) -> bool {
        self.name.is_none()
            && self.title.is_none()
            && self.department_id.is_none()
            && self.manager_id.is_none()
            && self.phone.is_none()
            && self.location.is_none()
            && self.timezone.is_none()
            && self.pronouns.is_none()
            && self.bio.is_none()
            && self.status_text.is_none()
            && self.status_emoji.is_none()
            && self.start_date.is_none()
    }
}

pub(crate) fn validate_group_name(name: &str) -> Result<()> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(invalid("invalid_group_name", "A name is required"));
    }
    if trimmed.len() > 100 {
        return Err(invalid(
            "invalid_group_name",
            "A name can be at most 100 characters",
        ));
    }
    if trimmed.contains('/') {
        return Err(invalid(
            "invalid_group_name",
            "A name cannot contain a slash",
        ));
    }
    Ok(())
}

fn validate_name(name: &str) -> Result<()> {
    validate_text(name, MAX_NAME, "invalid_name")?;
    if name.trim().is_empty() {
        return Err(invalid("invalid_name", "name cannot be empty"));
    }
    Ok(())
}

fn validate_email(email: &str) -> Result<()> {
    if email.len() > MAX_EMAIL
        || email.trim() != email
        || email.chars().any(char::is_whitespace)
        || email.matches('@').count() != 1
    {
        return Err(invalid("invalid_email", "email must be a valid address"));
    }
    let Some((local, domain)) = email.split_once('@') else {
        return Err(invalid("invalid_email", "email must be a valid address"));
    };
    if local.is_empty() || domain.is_empty() || !domain.contains('.') {
        return Err(invalid("invalid_email", "email must be a valid address"));
    }
    Ok(())
}

fn validate_text(value: &str, max: usize, code: &'static str) -> Result<()> {
    if value.chars().count() > max {
        return Err(invalid(code, "field is longer than allowed"));
    }
    Ok(())
}

fn invalid(code: &'static str, message: &'static str) -> Error {
    Error::BadRequest {
        code,
        message: message.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use omz_core::Error;
    use serde_json::json;

    use super::{create_request, validate_group_name, validate_new_person, validate_update};
    use crate::model::{NewPerson, PasswordKind, UpdatePerson};

    fn person(name: &str, email: &str) -> NewPerson {
        NewPerson {
            name: name.to_owned(),
            email: email.to_owned(),
            password: None,
            password_kind: PasswordKind::Temporary,
            roles: Vec::new(),
            title: None,
            department: None,
            department_id: None,
            team_ids: Vec::new(),
            manager_id: None,
        }
    }

    fn message(result: Result<(), Error>) -> String {
        match result {
            Err(Error::BadRequest {
                code: "invalid_group_name",
                message,
            }) => message,
            other => panic!("expected invalid_group_name, got {other:?}"),
        }
    }

    #[test]
    fn create_validation_normalizes_name_and_email_and_rejects_invalid_inputs() {
        let normalized = validate_new_person(person(" Ada Lovelace ", " ADA@example.org "))
            .expect("valid create request");
        assert_eq!(normalized.name, "Ada Lovelace");
        assert_eq!(normalized.email, "ada@example.org");
        for invalid in [person("  ", "a@example.org"), person("A", "bad")] {
            assert!(matches!(
                validate_new_person(invalid),
                Err(Error::BadRequest { .. })
            ));
        }
    }

    #[test]
    fn create_with_a_blank_department_succeeds_without_a_department() {
        for blank in ["", "  "] {
            let created = create_request(
                serde_json::from_value(json!({
                    "name": "Ada Lovelace",
                    "email": "ada@example.org",
                    "title": "",
                    "department": blank,
                }))
                .unwrap(),
            )
            .expect("a blank department is no department");
            assert_eq!(created.department, None);
            assert_eq!(created.department_id, None);
            assert_eq!(created.title, None);
        }
        let mut direct = person("Ada", "ada@example.org");
        direct.department = Some(" ".to_owned());
        direct.title = Some(String::new());
        let validated = validate_new_person(direct).expect("blank fields are dropped");
        assert_eq!(validated.department, None);
        assert_eq!(validated.title, None);
    }

    #[test]
    fn create_takes_a_department_id() {
        let id = uuid::Uuid::now_v7();
        let created = create_request(
            serde_json::from_value(json!({
                "name": "Ada Lovelace",
                "email": "ada@example.org",
                "department_id": id,
            }))
            .unwrap(),
        )
        .expect("department_id is accepted on create");
        assert_eq!(created.department_id, Some(id));
        assert_eq!(created.department, None);
    }

    #[test]
    fn create_and_update_enforce_text_and_email_boundaries() {
        let max_email = format!("{}@a.b", "x".repeat(316));
        assert!(validate_new_person(person(&"n".repeat(200), &max_email)).is_ok());

        let too_long_email = format!("{}@a.b", "x".repeat(317));
        let invalid_emails = [
            too_long_email.as_str(),
            "a b@example.org",
            "a@@example.org",
            "@example.org",
            "a@",
            "a@example",
        ];
        for email in invalid_emails {
            assert!(matches!(
                validate_new_person(person("A", email)),
                Err(Error::BadRequest {
                    code: "invalid_email",
                    ..
                })
            ));
        }
        assert!(matches!(
            validate_new_person(person(&"n".repeat(201), "a@example.org")),
            Err(Error::BadRequest {
                code: "invalid_name",
                ..
            })
        ));
        assert!(
            validate_update(&UpdatePerson {
                phone: Some("p".repeat(80)),
                ..UpdatePerson::default()
            })
            .is_ok()
        );
        assert!(matches!(
            validate_update(&UpdatePerson {
                phone: Some("p".repeat(81)),
                ..UpdatePerson::default()
            }),
            Err(Error::BadRequest {
                code: "invalid_phone",
                ..
            })
        ));
    }

    #[test]
    fn update_requires_a_field_and_limits_self_service_fields() {
        assert!(matches!(
            validate_update(&UpdatePerson::default()),
            Err(Error::BadRequest {
                code: "empty_update",
                ..
            })
        ));
        let self_update = UpdatePerson {
            phone: Some("555-0100".to_owned()),
            ..UpdatePerson::default()
        };
        assert!(validate_update(&self_update).is_ok());
        assert!(self_update.only_self_fields());
        let admin_update = UpdatePerson {
            manager_id: Some(Some(uuid::Uuid::now_v7())),
            ..UpdatePerson::default()
        };
        assert!(!admin_update.only_self_fields());
    }

    #[test]
    fn nullable_relationship_fields_distinguish_missing_null_and_values() {
        let absent: UpdatePerson = serde_json::from_value(json!({})).unwrap();
        let cleared: UpdatePerson = serde_json::from_value(json!({"department_id": null})).unwrap();
        let value = uuid::Uuid::now_v7();
        let set: UpdatePerson = serde_json::from_value(json!({"manager_id": value})).unwrap();
        assert_eq!(absent.department_id, None);
        assert_eq!(cleared.department_id, Some(None));
        assert_eq!(set.manager_id, Some(Some(value)));
    }

    #[test]
    fn group_names_cannot_escape_the_group_path() {
        assert!(validate_group_name("Research").is_ok());
        assert!(validate_group_name(&"g".repeat(100)).is_ok());
        assert!(matches!(
            validate_group_name(&"g".repeat(101)),
            Err(Error::BadRequest {
                code: "invalid_group_name",
                ..
            })
        ));
        assert_eq!(message(validate_group_name("")), "A name is required");
        assert_eq!(message(validate_group_name("   ")), "A name is required");
        assert_eq!(
            message(validate_group_name(&"g".repeat(101))),
            "A name can be at most 100 characters"
        );
        assert_eq!(
            message(validate_group_name("a/b")),
            "A name cannot contain a slash"
        );
        for name in ["", " /teams/other", "a/b"] {
            assert!(matches!(
                validate_group_name(name),
                Err(Error::BadRequest {
                    code: "invalid_group_name",
                    ..
                })
            ));
        }
    }
}
