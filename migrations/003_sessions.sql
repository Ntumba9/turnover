-- A visitor to the open demo gets their own set of rooms, so one person trying the
-- app cannot delete the rooms another person is looking at. Every row that belongs
-- to a set of rooms says which one. Existing rows are the shared board's set.

ALTER TABLE work_item ADD COLUMN session_id text NOT NULL DEFAULT 'shared';
ALTER TABLE change ADD COLUMN session_id text NOT NULL DEFAULT 'shared';
ALTER TABLE conflict ADD COLUMN session_id text NOT NULL DEFAULT 'shared';

-- The board reads the live rooms of one set, in room order.
DROP INDEX IF EXISTS work_item_live;
CREATE INDEX work_item_live ON work_item (session_id, service_date, room) WHERE deleted_at IS NULL;

-- A shift and a room's record are read from the change log of one set.
CREATE INDEX change_session_seq ON change (session_id, seq DESC);
