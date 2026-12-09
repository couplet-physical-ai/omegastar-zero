use std::fmt::Display;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::{Error, Result};

pub const DEFAULT_LIMIT: u32 = 50;
pub const MAX_LIMIT: u32 = 200;

/// Query parameters of every list endpoint: `?limit=&cursor=`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListQuery {
    pub limit: Option<u32>,
    /// Opaque `next_cursor` of the previous page.
    pub cursor: Option<String>,
}

impl ListQuery {
    /// Page size: `limit` clamped to 1..=200, or 50 when absent.
    pub fn limit(&self) -> u32 {
        self.limit
            .map_or(DEFAULT_LIMIT, |limit| limit.clamp(1, MAX_LIMIT))
    }

    /// The SQL `LIMIT` to fetch with: one row more than the page size shows whether a next page exists.
    pub fn fetch(&self) -> i64 {
        i64::from(self.limit()) + 1
    }

    /// The keyset key of the last row of the previous page, `None` on the first page.
    pub fn cursor_key<K: DeserializeOwned>(&self) -> Result<Option<K>> {
        self.cursor.as_deref().map(decode_cursor).transpose()
    }
}

/// One page of a list, in the wire shape `{"items":[…],"next_cursor":"…"|null}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Page<T> {
    pub items: Vec<T>,
    pub next_cursor: Option<String>,
}

impl<T> Page<T> {
    /// Builds a page from rows fetched in keyset order with `LIMIT query.fetch()`.
    /// `key` gives the keyset key of a row; the last kept row's key becomes `next_cursor`.
    pub fn from_rows<K: Serialize>(
        mut rows: Vec<T>,
        query: &ListQuery,
        key: impl Fn(&T) -> K,
    ) -> Result<Self> {
        let limit = usize::try_from(query.limit()).unwrap_or(usize::MAX);
        let next_cursor = if rows.len() > limit {
            rows.truncate(limit);
            rows.last()
                .map(|row| encode_cursor(&key(row)))
                .transpose()?
        } else {
            None
        };
        Ok(Self {
            items: rows,
            next_cursor,
        })
    }
}

pub fn encode_cursor<K: Serialize>(key: &K) -> Result<String> {
    Ok(URL_SAFE_NO_PAD.encode(serde_json::to_vec(key)?))
}

/// Decodes a cursor made by [`encode_cursor`]; anything else is a 400 `invalid_cursor`.
pub fn decode_cursor<K: DeserializeOwned>(cursor: &str) -> Result<K> {
    let bytes = URL_SAFE_NO_PAD
        .decode(cursor)
        .map_err(|source| invalid_cursor(&source))?;
    serde_json::from_slice(&bytes).map_err(|source| invalid_cursor(&source))
}

fn invalid_cursor(source: &dyn Display) -> Error {
    Error::BadRequest {
        code: "invalid_cursor",
        message: format!("invalid cursor: {source}"),
    }
}

#[cfg(test)]
mod tests {
    use uuid::Uuid;

    use super::{ListQuery, Page, decode_cursor, encode_cursor};
    use crate::Error;

    fn query(limit: Option<u32>) -> ListQuery {
        ListQuery {
            limit,
            cursor: None,
        }
    }

    #[test]
    fn limit_is_clamped() {
        for (asked, got) in [(None, 50), (Some(0), 1), (Some(20), 20), (Some(500), 200)] {
            assert_eq!(query(asked).limit(), got, "{asked:?}");
        }
        assert_eq!(query(Some(20)).fetch(), 21);
    }

    #[test]
    fn cursor_round_trips() {
        let key = (1_733_000_000_i64, Uuid::now_v7());
        let cursor = encode_cursor(&key).unwrap();
        assert!(
            cursor
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        );
        assert_eq!(decode_cursor::<(i64, Uuid)>(&cursor).unwrap(), key);
        let query = ListQuery {
            limit: None,
            cursor: Some(cursor),
        };
        assert_eq!(query.cursor_key::<(i64, Uuid)>().unwrap(), Some(key));
        assert_eq!(ListQuery::default().cursor_key::<i64>().unwrap(), None);
    }

    #[test]
    fn bad_cursors_are_bad_requests() {
        let not_json = encode_cursor(&"text").unwrap();
        for cursor in ["***", "", not_json.as_str()] {
            assert!(
                matches!(
                    decode_cursor::<(i64, Uuid)>(cursor),
                    Err(Error::BadRequest {
                        code: "invalid_cursor",
                        ..
                    })
                ),
                "{cursor}"
            );
        }
    }

    #[test]
    fn a_full_page_has_a_cursor_to_the_next() {
        let rows: Vec<u32> = (1..=4).collect();
        let page = Page::from_rows(rows, &query(Some(3)), |row| *row).unwrap();
        assert_eq!(page.items, vec![1, 2, 3]);
        assert_eq!(decode_cursor::<u32>(&page.next_cursor.unwrap()).unwrap(), 3);
    }

    #[test]
    fn the_last_page_has_no_cursor() {
        for rows in [vec![1, 2, 3], vec![1], vec![]] {
            let page = Page::from_rows(rows.clone(), &query(Some(3)), |row: &u32| *row).unwrap();
            assert_eq!(page.items, rows);
            assert_eq!(page.next_cursor, None);
        }
    }
}
