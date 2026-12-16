//! What every Sign operation starts with: the caller's permission, a running engine and their own account.

use axum::extract::Multipart;
use axum::http::StatusCode;
use omz_core::{Actor, AppState, Error, Result};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::documenso::Documenso;
use crate::engine::{self, Phase};
use crate::model::{Person, invalid};
use crate::people::{self, Account};
use crate::{ADMIN, READ, WRITE};

/// The largest PDF people upload.
pub(crate) const MAX_PDF: usize = 20 << 20;

/// A person calling the engine as themselves.
#[derive(Debug)]
pub(crate) struct Caller {
    pub(crate) person: Uuid,
    pub(crate) account: Account,
    pub(crate) engine: Documenso,
    pub(crate) public_url: Option<String>,
}

impl Caller {
    pub(crate) fn me(&self) -> &Person {
        &self.account.person
    }
}

/// What the caller needs for an operation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Need {
    Read,
    Write,
}

impl Need {
    const fn permission(self) -> &'static str {
        match self {
            Self::Read => READ,
            Self::Write => WRITE,
        }
    }
}

/// A person with `need`'s permission, an installed and running engine, and the person's account.
pub(crate) async fn caller(app: &AppState, actor: &Actor, need: Need) -> Result<Caller> {
    actor.require(need.permission())?;
    let person = actor.person().ok_or_else(|| Error::Forbidden {
        permission: "a person's sign-in or key (Sign acts as a person)".to_owned(),
    })?;
    let state = engine::load(app).await?;
    match state.phase {
        Phase::Installed => {}
        Phase::Absent => return Err(engine::not_installed()),
        Phase::Installing => return Err(engine::not_ready("Sign is still being installed")),
        Phase::Failed => {
            return Err(engine::not_ready(
                "the Sign installation failed; an admin installs it again",
            ));
        }
    }
    if !state.enabled {
        return Err(engine::not_ready("Sign is turned off"));
    }
    let base = state
        .base()
        .ok_or_else(|| engine::not_ready("the signing engine has no address yet"))?;
    let account = people::ensure(app, person).await?;
    Ok(Caller {
        person,
        engine: account.client(app, &base),
        account,
        public_url: state.public_url,
    })
}

pub(crate) fn require_admin(actor: &Actor) -> Result<()> {
    actor.require(ADMIN)
}

/// `{items}` without paging.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub(crate) struct List<T> {
    pub(crate) items: Vec<T>,
}

/// `limit` and `cursor`, with `q`.
#[derive(Debug, Clone, Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub(crate) struct Paging {
    /// 1 to 100, default 50.
    pub(crate) limit: Option<u32>,
    /// The `next_cursor` of the page before.
    pub(crate) cursor: Option<String>,
    /// Words in the title.
    pub(crate) q: Option<String>,
}

impl Paging {
    pub(crate) fn per_page(&self) -> u32 {
        self.limit.unwrap_or(50).clamp(1, 100)
    }

    /// The engine's 1-based page.
    pub(crate) fn page(&self) -> u32 {
        self.cursor
            .as_deref()
            .and_then(|c| c.parse().ok())
            .filter(|p| *p >= 1)
            .unwrap_or(1)
    }

    /// The cursor of the next page, when the engine has more.
    pub(crate) fn next(&self, total_pages: u64) -> Option<String> {
        let page = self.page();
        (u64::from(page) < total_pages).then(|| (page + 1).to_string())
    }
}

/// A PDF upload: `file` and an optional `title`. Only its schema is used; [`read_upload`] reads the form.
#[derive(Debug, Clone, ToSchema)]
#[expect(dead_code, reason = "describes the multipart form in the API document")]
pub(crate) struct UploadForm {
    /// The PDF, at most 20 MiB.
    #[schema(value_type = String, format = Binary)]
    pub(crate) file: String,
    /// Defaults to the file name.
    pub(crate) title: Option<String>,
}

/// What an upload carried.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Upload {
    pub(crate) title: String,
    pub(crate) file_name: String,
    pub(crate) pdf: Vec<u8>,
}

/// Reads `file` and `title` from a multipart upload and checks the file is a PDF.
pub(crate) async fn read_upload(mut form: Multipart) -> Result<Upload> {
    let mut pdf = None;
    let mut file_name = String::from("document.pdf");
    let mut title = None;
    while let Some(field) = form
        .next_field()
        .await
        .map_err(|error| invalid("file", &format!("the upload broke off: {error}")))?
    {
        match field.name() {
            Some("file") => {
                if let Some(name) = field.file_name() {
                    file_name = name.to_owned();
                }
                let bytes = field
                    .bytes()
                    .await
                    .map_err(|error| invalid("file", &format!("the upload broke off: {error}")))?;
                pdf = Some(bytes.to_vec());
            }
            Some("title") => {
                let text = field
                    .text()
                    .await
                    .map_err(|error| invalid("title", &error.to_string()))?;
                title = Some(text);
            }
            Some(_) | None => {}
        }
    }
    let pdf = pdf.ok_or_else(|| invalid("file", "is required: a PDF"))?;
    check_pdf(&pdf)?;
    let title = title
        .map(|t| t.trim().to_owned())
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| {
            file_name
                .trim_end_matches(".pdf")
                .trim_end_matches(".PDF")
                .to_owned()
        });
    Ok(Upload {
        title,
        file_name,
        pdf,
    })
}

/// Checks `bytes` look like a PDF of an accepted size.
pub(crate) fn check_pdf(bytes: &[u8]) -> Result<()> {
    if bytes.len() > MAX_PDF {
        return Err(Error::Domain {
            status: StatusCode::PAYLOAD_TOO_LARGE,
            code: "sign_invalid",
            message: "file: is larger than 20 MiB".to_owned(),
            hint: "Upload a smaller PDF.",
        });
    }
    if !bytes.starts_with(b"%PDF-") {
        return Err(invalid("file", "is not a PDF"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{Paging, check_pdf};

    #[test]
    fn pages_follow_the_cursor() {
        let first = Paging::default();
        assert_eq!((first.page(), first.per_page()), (1, 50));
        assert_eq!(first.next(3).as_deref(), Some("2"));
        let last = Paging {
            cursor: Some("3".to_owned()),
            limit: Some(500),
            q: None,
        };
        assert_eq!((last.page(), last.per_page()), (3, 100));
        assert_eq!(last.next(3), None);
        let odd = Paging {
            cursor: Some("x".to_owned()),
            limit: Some(0),
            q: None,
        };
        assert_eq!((odd.page(), odd.per_page()), (1, 1));
    }

    #[test]
    fn only_pdfs_get_through() {
        assert!(check_pdf(b"%PDF-1.7\n...").is_ok());
        assert!(check_pdf(b"PK\x03\x04").is_err());
        assert!(check_pdf(&vec![b'%'; super::MAX_PDF + 1]).is_err());
    }
}
