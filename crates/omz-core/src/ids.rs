use uuid::Uuid;

use crate::{Error, Result};

/// Checks a client-supplied id: it must be a version 7 UUID, so ids sort by creation time.
/// `None` mints one.
pub fn require_v7(id: Option<Uuid>) -> Result<Uuid> {
    match id {
        None => Ok(Uuid::now_v7()),
        Some(id) if id.get_version_num() == 7 => Ok(id),
        Some(_) => Err(Error::BadRequest {
            code: "invalid_id",
            message: "id must be a version 7 UUID".to_owned(),
        }),
    }
}

/// Declares a UUID newtype for one kind of record: `omz_core::id_type!(pub PersonId);`.
///
/// The type serializes as a bare UUID string and binds to Postgres `uuid` columns.
/// The calling crate needs `serde`, `sqlx` and `uuid` as dependencies.
#[macro_export]
macro_rules! id_type {
    ($(#[$meta:meta])* $vis:vis $name:ident) => {
        $(#[$meta])*
        #[derive(
            Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord,
            ::serde::Serialize, ::serde::Deserialize, ::sqlx::Type,
        )]
        #[serde(transparent)]
        #[sqlx(transparent)]
        $vis struct $name(pub ::uuid::Uuid);

        impl $name {
            /// A fresh time-ordered id.
            $vis fn generate() -> Self {
                Self(::uuid::Uuid::now_v7())
            }
        }

        impl ::core::fmt::Display for $name {
            fn fmt(&self, f: &mut ::core::fmt::Formatter<'_>) -> ::core::fmt::Result {
                ::core::fmt::Display::fmt(&self.0, f)
            }
        }
    };
}

#[cfg(test)]
mod tests {
    use uuid::Uuid;

    use super::require_v7;
    use crate::Error;

    crate::id_type!(TestId);

    #[test]
    fn client_ids_must_be_v7() {
        let v7 = Uuid::now_v7();
        assert_eq!(require_v7(Some(v7)).unwrap(), v7);
        assert!(matches!(
            require_v7(Some(Uuid::max())),
            Err(Error::BadRequest {
                code: "invalid_id",
                ..
            })
        ));
        assert_eq!(require_v7(None).unwrap().get_version_num(), 7);
    }

    #[test]
    fn id_types_are_bare_uuids_on_the_wire() {
        let id = TestId::generate();
        assert_eq!(id.0.get_version_num(), 7);
        let json = serde_json::to_string(&id).unwrap();
        assert_eq!(json, format!("\"{id}\""));
        assert_eq!(serde_json::from_str::<TestId>(&json).unwrap(), id);
    }
}
