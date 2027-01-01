-- A removal can be taken back. The row was kept when it was removed, so putting
-- the room back is the same room, with the notes and history it had, rather than
-- a new one under the same name.

ALTER TABLE operation DROP CONSTRAINT operation_type_check;
ALTER TABLE operation ADD CONSTRAINT operation_type_check CHECK (type IN ('create', 'set', 'delete', 'restore'));
