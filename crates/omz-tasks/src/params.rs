//! Query parameters of the `tasks.*` operations.

use omz_core::ListQuery;
use serde::Deserialize;
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

use crate::model::Priority;

/// `?limit=&cursor=`
#[derive(Debug, Clone, Default, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub(crate) struct PageQuery {
    /// At most 200; 50 when left out.
    pub(crate) limit: Option<u32>,
    /// `next_cursor` of the previous page.
    pub(crate) cursor: Option<String>,
}

impl PageQuery {
    pub(crate) fn list(self) -> ListQuery {
        ListQuery {
            limit: self.limit,
            cursor: self.cursor,
        }
    }
}

/// `?workspace=&archived=&limit=&cursor=`
#[derive(Debug, Clone, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub(crate) struct ProjectsQuery {
    /// From `tasks.workspaces`; the one workspace when left out.
    pub(crate) workspace: Option<String>,
    /// `true` lists only archived projects, `false` only the others; both when left out.
    pub(crate) archived: Option<bool>,
    pub(crate) limit: Option<u32>,
    /// `next_cursor` of the previous page.
    pub(crate) cursor: Option<String>,
}

/// What `tasks.list` sorts by.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum TaskSort {
    CreatedAt,
    Priority,
    DueDate,
    Position,
    Title,
    Number,
}

impl TaskSort {
    pub(crate) fn engine(self) -> &'static str {
        match self {
            Self::CreatedAt => "createdAt",
            Self::Priority => "priority",
            Self::DueDate => "dueDate",
            Self::Position => "position",
            Self::Title => "title",
            Self::Number => "number",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SortOrder {
    Asc,
    Desc,
}

impl SortOrder {
    pub(crate) fn engine(self) -> &'static str {
        match self {
            Self::Asc => "asc",
            Self::Desc => "desc",
        }
    }
}

/// `?status=&priority=&assignee_id=&due_before=&due_after=&sort=&order=&limit=&cursor=`
#[derive(Debug, Clone, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub(crate) struct TasksQuery {
    /// A status id, such as `in-progress`.
    pub(crate) status: Option<String>,
    pub(crate) priority: Option<Priority>,
    /// Only tasks assigned to this person.
    pub(crate) assignee_id: Option<Uuid>,
    /// Only tasks due before this day, `YYYY-MM-DD`.
    pub(crate) due_before: Option<String>,
    /// Only tasks due after this day, `YYYY-MM-DD`.
    pub(crate) due_after: Option<String>,
    #[param(inline)]
    pub(crate) sort: Option<TaskSort>,
    #[param(inline)]
    pub(crate) order: Option<SortOrder>,
    /// At most 100.
    pub(crate) limit: Option<u32>,
    /// `next_cursor` of the previous page.
    pub(crate) cursor: Option<String>,
}

/// `?q=&project=&limit=`
#[derive(Debug, Clone, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub(crate) struct SearchQuery {
    /// Words in the title or description.
    pub(crate) q: String,
    /// Only this project, by id or key.
    pub(crate) project: Option<String>,
    /// At most 50; 20 when left out.
    pub(crate) limit: Option<u32>,
}
