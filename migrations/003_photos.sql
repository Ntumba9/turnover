-- A picture on a maintenance ticket. The bytes live here because there is no
-- blob store behind this, and the row is small on purpose: the phone shrinks the
-- picture before it ever leaves the device.

CREATE TABLE photo (
  id         uuid PRIMARY KEY,
  item_id    uuid NOT NULL,
  mime       text NOT NULL CHECK (mime IN ('image/jpeg', 'image/png')),
  width      integer NOT NULL CHECK (width > 0),
  height     integer NOT NULL CHECK (height > 0),
  byte_size  integer NOT NULL CHECK (byte_size > 0),
  bytes      bytea NOT NULL,
  actor      text NOT NULL,
  device_id  text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX photo_item ON photo (item_id);
