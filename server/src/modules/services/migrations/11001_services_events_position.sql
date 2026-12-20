-- Where each module's events go on, as the audit log's commit-order position.
-- `events_cursor` keeps the id that v0.2.5 stored; a module without a position goes on from that id.
ALTER TABLE omz.services_modules ADD COLUMN events_position text;
