-- A change is not always somebody typing a value. Settling a decision writes a value
-- one side already had, and the record should say the desk settled it rather than
-- claim the person at the desk wrote it. 'edit' is every ordinary write.

ALTER TABLE change ADD COLUMN reason text NOT NULL DEFAULT 'edit';
ALTER TABLE change ADD CONSTRAINT change_reason_check CHECK (reason IN ('edit', 'kept', 'took'));
