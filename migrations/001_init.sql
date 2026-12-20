-- Turnover: work items, one row per field, so each field carries its own version.

CREATE TABLE work_item (
  id           uuid PRIMARY KEY,
  kind         text NOT NULL CHECK (kind IN ('housekeeping', 'maintenance')),
  room         text NOT NULL,
  service_date date NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- The authoritative value of every field, with the version clients must match.
CREATE TABLE work_item_field (
  item_id    uuid NOT NULL REFERENCES work_item (id) ON DELETE CASCADE,
  field      text NOT NULL,
  value      jsonb NOT NULL,
  rev        integer NOT NULL CHECK (rev > 0),
  actor      text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (item_id, field)
);

-- Every applied field change, in order. Phones pull from here with a cursor.
CREATE TABLE change (
  seq       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  item_id   uuid NOT NULL,
  field     text NOT NULL,
  value     jsonb NOT NULL,
  rev       integer NOT NULL,
  actor     text NOT NULL,
  device_id text NOT NULL,
  op_id     uuid NOT NULL,
  at        timestamptz NOT NULL DEFAULT now()
);

-- One row per operation received. The primary key is what makes a retry safe:
-- the stored result is returned again instead of applying the change twice.
CREATE TABLE operation (
  op_id       uuid PRIMARY KEY,
  device_id   text NOT NULL,
  actor       text NOT NULL,
  type        text NOT NULL CHECK (type IN ('create', 'set')),
  item_id     uuid NOT NULL,
  field       text,
  base_rev    integer,
  client_ts   timestamptz,
  received_at timestamptz NOT NULL DEFAULT now(),
  outcome     text NOT NULL DEFAULT 'pending',
  result      jsonb NOT NULL
);

-- A conflict is one field, not one record.
CREATE TABLE conflict (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id     uuid NOT NULL,
  field       text NOT NULL,
  op_id       uuid NOT NULL,
  device_id   text NOT NULL,
  actor       text NOT NULL,
  mine        jsonb,
  theirs      jsonb,
  base_rev    integer NOT NULL,
  current_rev integer NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolution  text CHECK (resolution IN ('mine', 'theirs'))
);

-- At most one open conflict per field, so a field cannot pile them up.
CREATE UNIQUE INDEX conflict_open_unique ON conflict (item_id, field) WHERE resolved_at IS NULL;
