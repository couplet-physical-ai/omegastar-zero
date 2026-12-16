//! Downloads: the page is checked again on every request, then the bytes are served with the attachment's own type
//! and name, `nosniff` and a sandboxing CSP.

use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use omz_core::{AppState, Result};
use url::form_urlencoded::byte_serialize;
use uuid::Uuid;

use super::ContentQuery;
use super::kind::{OCTETS, inline};
use super::{hidden, not_found};
use crate::blobs;
use crate::caller::{Caller, Level};
use crate::db::acl;

const SANDBOX: &str = "sandbox; default-src 'none'";

/// Which bytes a download asks for.
#[derive(Debug, Clone, Copy)]
pub(super) enum Wanted {
    /// An attachment by its id.
    Attachment(Uuid),
    /// The live attachment of a page by its file id.
    File(Uuid, Uuid),
}

/// What a download serves, access already checked.
#[derive(Debug)]
pub(super) struct Opened {
    file: Uuid,
    filename: String,
    mime: String,
}

pub(super) async fn open(state: &AppState, caller: &Caller, wanted: Wanted) -> Result<Opened> {
    let pool = state.db()?.pool();
    let row: Option<(Uuid, Uuid, String, String)> = match wanted {
        Wanted::Attachment(id) => {
            sqlx::query_as(
                "SELECT page_id, blob_id, filename, mime FROM omz.docs_page_attachments \
                 WHERE id = $1 AND deleted_at IS NULL",
            )
            .bind(id)
            .fetch_optional(pool)
            .await?
        }
        Wanted::File(page, file) => {
            sqlx::query_as(
                "SELECT page_id, blob_id, filename, mime FROM omz.docs_page_attachments \
                 WHERE page_id = $1 AND blob_id = $2 AND deleted_at IS NULL ORDER BY id DESC LIMIT 1",
            )
            .bind(page)
            .bind(file)
            .fetch_optional(pool)
            .await?
        }
    };
    let page = match wanted {
        Wanted::Attachment(_) => row.as_ref().map_or(Uuid::nil(), |found| found.0),
        Wanted::File(page, _) => page,
    };
    let access = acl::page(state, caller, page).await.map_err(hidden)?;
    access.require(Level::View).map_err(hidden)?;
    let (_, file, filename, mime) = row.ok_or_else(not_found)?;
    acl::audit_break_glass(state, caller, &access).await?;
    Ok(Opened {
        file,
        filename,
        mime,
    })
}

pub(super) async fn serve(
    state: &AppState,
    opened: Opened,
    query: &ContentQuery,
    request: &HeaderMap,
) -> Result<Response> {
    let mut conn = state.db()?.pool().acquire().await?;
    let (file, bytes) = blobs::load(&mut conn, state, opened.file)
        .await?
        .ok_or_else(not_found)?;
    let tag = format!("\"{}\"", hex::encode(file.sha256));
    if acl::not_modified(request, &tag) {
        return Ok((StatusCode::NOT_MODIFIED, acl::cache_headers(&tag)).into_response());
    }
    let shown = HeaderValue::from_str(&opened.mime).unwrap_or(HeaderValue::from_static(OCTETS));
    let shown_as = if query.download || !inline(&opened.mime) {
        Shown::Attachment
    } else {
        Shown::Inline
    };
    let disposition = disposition(&opened.filename, shown_as);
    let headers = [
        (header::CONTENT_TYPE, shown),
        (header::CONTENT_DISPOSITION, disposition),
        (
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        ),
        (
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static(SANDBOX),
        ),
    ];
    Ok((headers, acl::cache_headers(&tag), bytes).into_response())
}

/// How a browser shows a download.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Shown {
    Inline,
    Attachment,
}

/// `inline` or `attachment` with an ASCII `filename` and the exact UTF-8 name as `filename*` (RFC 6266).
pub(super) fn disposition(filename: &str, shown: Shown) -> HeaderValue {
    let kind = match shown {
        Shown::Attachment => "attachment",
        Shown::Inline => "inline",
    };
    let ascii: String = filename
        .chars()
        .map(|ch| {
            if ch.is_ascii_graphic() && ch != '"' && ch != '\\' || ch == ' ' {
                ch
            } else {
                '_'
            }
        })
        .collect();
    let encoded: String = byte_serialize(filename.as_bytes())
        .collect::<String>()
        .replace('+', "%20");
    HeaderValue::from_str(&format!(
        "{kind}; filename=\"{ascii}\"; filename*=UTF-8''{encoded}"
    ))
    .unwrap_or(HeaderValue::from_static("attachment"))
}

#[cfg(test)]
mod tests {
    use super::{Shown, disposition};

    #[test]
    fn dispositions_quote_safely_and_keep_the_utf8_name() {
        assert_eq!(
            disposition("a b.txt", Shown::Attachment),
            "attachment; filename=\"a b.txt\"; filename*=UTF-8''a%20b.txt"
        );
        assert_eq!(
            disposition("é\"\\.png", Shown::Inline),
            "inline; filename=\"___.png\"; filename*=UTF-8''%C3%A9%22%5C.png"
        );
    }
}
