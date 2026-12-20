-- The transaction that wrote each audit entry, so readers can take entries in the order they became visible.
-- Entries written by v0.2.5 and earlier keep `0` and their id order; all of them have committed.
-- The default stays on the column, so an older server that inserts without `xact` still fills it.
ALTER TABLE omz.audit_log ADD COLUMN xact xid8 NOT NULL DEFAULT '0';
ALTER TABLE omz.audit_log ALTER COLUMN xact SET DEFAULT pg_current_xact_id();
CREATE INDEX audit_log_xact_idx ON omz.audit_log (xact, id);
