-- The task engine's account of each person, made by the people sync or on their first call.
-- `admin` says the engine has them as a workspace admin, for people with tasks:admin.
-- `key_ready` says their engine API key is in the module secrets as `key:<person_id>`.
CREATE TABLE omz.tasks_people (
    person_id uuid PRIMARY KEY,
    user_id text NOT NULL UNIQUE,
    email text NOT NULL,
    name text NOT NULL,
    active boolean NOT NULL DEFAULT true,
    admin boolean NOT NULL DEFAULT false,
    key_ready boolean NOT NULL DEFAULT false,
    synced_at timestamptz NOT NULL DEFAULT now()
);

-- The webhook each project sends its events to, as last registered.
CREATE TABLE omz.tasks_hooks (
    project_id text PRIMARY KEY,
    url text NOT NULL,
    registered_at timestamptz NOT NULL DEFAULT now()
);
