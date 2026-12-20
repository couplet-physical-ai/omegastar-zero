CREATE TABLE omz.people_departments (
    id uuid PRIMARY KEY,
    name text NOT NULL,
    description text,
    lead_id uuid,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX people_departments_name_idx ON omz.people_departments (lower(name));

CREATE TABLE omz.people_teams (
    id uuid PRIMARY KEY,
    name text NOT NULL,
    description text,
    lead_id uuid,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX people_teams_name_idx ON omz.people_teams (lower(name));

CREATE TABLE omz.people (
    id uuid PRIMARY KEY,
    email text NOT NULL UNIQUE,
    name text NOT NULL,
    title text,
    department_id uuid REFERENCES omz.people_departments(id) ON DELETE SET NULL,
    manager_id uuid REFERENCES omz.people(id) ON DELETE SET NULL,
    phone text,
    location text,
    timezone text,
    pronouns text,
    bio text,
    status_text text,
    status_emoji text,
    start_date date,
    photo bytea,
    photo_content_type text,
    photo_version integer NOT NULL DEFAULT 0,
    provisioning_status text NOT NULL DEFAULT 'ready',
    active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX people_manager_idx ON omz.people (manager_id, id);
CREATE INDEX people_department_idx ON omz.people (department_id, id);
CREATE INDEX people_active_id_idx ON omz.people (active, id);
ALTER TABLE omz.people_departments
    ADD CONSTRAINT people_departments_lead_fk
    FOREIGN KEY (lead_id) REFERENCES omz.people(id) ON DELETE SET NULL;
ALTER TABLE omz.people_teams
    ADD CONSTRAINT people_teams_lead_fk
    FOREIGN KEY (lead_id) REFERENCES omz.people(id) ON DELETE SET NULL;
CREATE INDEX people_teams_lead_idx ON omz.people_teams (lead_id);
CREATE INDEX people_departments_lead_idx ON omz.people_departments (lead_id);
