-- Everyone a task is assigned to, in order, as the server last wrote the list.
-- The task engine keeps one assignee per task: the first of this list. A task with no rows here has the
-- engine's assignee alone, which is how every task made before this table reads.
CREATE TABLE omz.tasks_assignees (
    task_id text NOT NULL,
    project_id text NOT NULL,
    person_id uuid NOT NULL,
    position integer NOT NULL,
    PRIMARY KEY (task_id, person_id)
);

CREATE INDEX tasks_assignees_person ON omz.tasks_assignees (person_id, project_id);
