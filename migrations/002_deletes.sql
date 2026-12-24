-- Deleting an item keeps the row and marks it, so a phone that was offline can
-- still learn that the room is gone, and a delete that arrives twice is still
-- one delete.

ALTER TABLE work_item ADD COLUMN deleted_at timestamptz;

ALTER TABLE operation DROP CONSTRAINT operation_type_check;
ALTER TABLE operation ADD CONSTRAINT operation_type_check CHECK (type IN ('create', 'set', 'delete'));

-- Listing the rooms a phone can see stays cheap as the tombstones pile up.
CREATE INDEX work_item_live ON work_item (service_date, room) WHERE deleted_at IS NULL;
