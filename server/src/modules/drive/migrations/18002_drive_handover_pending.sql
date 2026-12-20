-- A pending hand-over: People deleted someone without naming a receiver while Drive could not hand their files to
-- the admin doing it (Drive off, starting or failing, or no person made the delete). Their engine account and space
-- stay; an admin hands them over later (drive.handovers_assign), which fills in the receiver and the folder, or
-- discards them (drive.handovers_delete), which removes the space. `reason` says why it waits.
ALTER TABLE omz.drive_handovers
  ALTER COLUMN receiver_id DROP NOT NULL,
  ALTER COLUMN receiver_name DROP NOT NULL,
  ALTER COLUMN drive_id DROP NOT NULL,
  ALTER COLUMN folder_id DROP NOT NULL,
  ALTER COLUMN folder_name DROP NOT NULL,
  ADD COLUMN reason text;

-- One pending hand-over per leaver (a retried delete records it once).
CREATE UNIQUE INDEX drive_handovers_pending_key ON omz.drive_handovers (leaver_id) WHERE removed_at IS NULL AND receiver_id IS NULL;
