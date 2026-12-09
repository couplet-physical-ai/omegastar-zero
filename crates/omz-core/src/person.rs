use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// The person another module provisions or deactivates accounts for. `id` is the identity provider's user id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PersonRef {
    pub id: Uuid,
    pub email: String,
    pub name: String,
}
