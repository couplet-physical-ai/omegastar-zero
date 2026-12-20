-- Watchers, stars and visits.

CREATE TABLE omz.docs_watchers (
  person_id    uuid NOT NULL REFERENCES omz.people(id) ON DELETE CASCADE,
  target_kind  text NOT NULL CHECK (target_kind IN ('page', 'space')),
  target_id    uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (person_id, target_kind, target_id)
);
CREATE INDEX docs_watchers_target_idx ON omz.docs_watchers (target_kind, target_id);

CREATE TABLE omz.docs_stars (
  person_id    uuid NOT NULL REFERENCES omz.people(id) ON DELETE CASCADE,
  target_kind  text NOT NULL CHECK (target_kind IN ('page', 'space')),
  target_id    uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (person_id, target_kind, target_id)
);
CREATE INDEX docs_stars_person_idx ON omz.docs_stars (person_id, created_at DESC);

-- Recents and view counts: one row per (person, page), bumped at most once a minute.
CREATE TABLE omz.docs_visits (
  person_id   uuid NOT NULL REFERENCES omz.people(id) ON DELETE CASCADE,
  page_id     uuid NOT NULL REFERENCES omz.docs_pages(id) ON DELETE CASCADE,
  visited_at  timestamptz NOT NULL DEFAULT now(),
  visits      integer NOT NULL DEFAULT 1,
  edited_at   timestamptz,
  PRIMARY KEY (person_id, page_id)
);
CREATE INDEX docs_visits_recent_idx ON omz.docs_visits (person_id, visited_at DESC);
CREATE INDEX docs_visits_page_idx ON omz.docs_visits (page_id);
