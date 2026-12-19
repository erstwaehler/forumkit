-- ForumKit MVP domain schema. Every row is event-scoped; composite foreign keys
-- on (event_id, id) make cross-event references impossible at the database level.
-- Participants are opaque references with a synthetic display label only.
CREATE SCHEMA IF NOT EXISTS mvp;

CREATE TABLE mvp.event (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  venue text NOT NULL DEFAULT '' CHECK (char_length(venue) <= 160),
  time_zone text NOT NULL CHECK (char_length(time_zone) BETWEEN 1 AND 64),
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  phase text NOT NULL DEFAULT 'draft' CHECK (phase IN (
    'draft', 'preferences_open', 'preferences_closed',
    'allocation_draft', 'allocation_published', 'admission'
  )),
  preferences_open_from timestamptz,
  preferences_open_until timestamptz,
  preference_count integer NOT NULL DEFAULT 3 CHECK (preference_count BETWEEN 1 AND 6),
  assignment_count integer NOT NULL DEFAULT 2 CHECK (assignment_count BETWEEN 1 AND 4),
  market_name text NOT NULL DEFAULT 'Politischer Markt' CHECK (char_length(market_name) BETWEEN 1 AND 80),
  market_location text NOT NULL DEFAULT '' CHECK (char_length(market_location) <= 120),
  is_synthetic boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_on >= starts_on),
  CHECK (preference_count >= assignment_count),
  CHECK (
    preferences_open_from IS NULL OR preferences_open_until IS NULL
    OR preferences_open_until > preferences_open_from
  )
);

CREATE TABLE mvp.staff_membership (
  event_id uuid NOT NULL REFERENCES mvp.event (id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES auth."user" ("id") ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('organizer')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (event_id, user_id)
);

CREATE TABLE mvp.time_slot (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES mvp.event (id) ON DELETE CASCADE,
  code text NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9-]{0,15}$'),
  label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 80),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  CHECK (ends_at > starts_at),
  UNIQUE (event_id, code),
  UNIQUE (event_id, id)
);

CREATE TABLE mvp.school (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES mvp.event (id) ON DELETE CASCADE,
  code text NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9-]{0,15}$'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  -- Per-cohort political market visit: participants of this school are at the
  -- market during this slot and therefore unavailable for discussions in it.
  market_slot_id uuid,
  UNIQUE (event_id, code),
  UNIQUE (event_id, id),
  FOREIGN KEY (event_id, market_slot_id) REFERENCES mvp.time_slot (event_id, id) ON DELETE RESTRICT
);

CREATE TABLE mvp.room (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES mvp.event (id) ON DELETE CASCADE,
  code text NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9-]{0,15}$'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  capacity integer NOT NULL CHECK (capacity BETWEEN 1 AND 5000),
  UNIQUE (event_id, code),
  UNIQUE (event_id, id)
);

CREATE TABLE mvp.topic (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES mvp.event (id) ON DELETE CASCADE,
  code text NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9-]{0,15}$'),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 600),
  UNIQUE (event_id, code),
  UNIQUE (event_id, id)
);

CREATE TABLE mvp.session (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES mvp.event (id) ON DELETE CASCADE,
  topic_id uuid NOT NULL,
  room_id uuid NOT NULL,
  slot_id uuid NOT NULL,
  capacity integer NOT NULL CHECK (capacity BETWEEN 1 AND 5000),
  UNIQUE (event_id, id),
  UNIQUE (room_id, slot_id),
  FOREIGN KEY (event_id, topic_id) REFERENCES mvp.topic (event_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (event_id, room_id) REFERENCES mvp.room (event_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (event_id, slot_id) REFERENCES mvp.time_slot (event_id, id) ON DELETE RESTRICT
);

CREATE TABLE mvp.participant (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES mvp.event (id) ON DELETE CASCADE,
  school_id uuid NOT NULL,
  ref text NOT NULL CHECK (ref ~ '^[A-Za-z0-9_-]{1,40}$'),
  display_label text NOT NULL CHECK (char_length(display_label) BETWEEN 1 AND 80),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_id, ref),
  UNIQUE (event_id, id),
  FOREIGN KEY (event_id, school_id) REFERENCES mvp.school (event_id, id) ON DELETE RESTRICT
);
CREATE INDEX participant_school_idx ON mvp.participant (event_id, school_id);

CREATE TABLE mvp.invitation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES mvp.event (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('participant', 'scanner')),
  participant_id uuid,
  label text NOT NULL DEFAULT '' CHECK (char_length(label) <= 80),
  code_hash bytea NOT NULL UNIQUE,
  code_hint text NOT NULL CHECK (char_length(code_hint) <= 8),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  redemption_count integer NOT NULL DEFAULT 0,
  max_redemptions integer NOT NULL DEFAULT 10 CHECK (max_redemptions BETWEEN 1 AND 100),
  last_redeemed_at timestamptz,
  CHECK ((kind = 'participant') = (participant_id IS NOT NULL)),
  FOREIGN KEY (event_id, participant_id) REFERENCES mvp.participant (event_id, id) ON DELETE CASCADE
);
CREATE INDEX invitation_participant_idx ON mvp.invitation (event_id, participant_id);

CREATE TABLE mvp.access_session (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash bytea NOT NULL UNIQUE,
  event_id uuid NOT NULL REFERENCES mvp.event (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('participant', 'scanner')),
  participant_id uuid,
  invitation_id uuid NOT NULL REFERENCES mvp.invitation (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CHECK ((kind = 'participant') = (participant_id IS NOT NULL)),
  FOREIGN KEY (event_id, participant_id) REFERENCES mvp.participant (event_id, id) ON DELETE CASCADE
);

CREATE TABLE mvp.preference_submission (
  participant_id uuid PRIMARY KEY,
  event_id uuid NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (event_id, participant_id) REFERENCES mvp.participant (event_id, id) ON DELETE CASCADE
);
CREATE INDEX preference_submission_event_idx ON mvp.preference_submission (event_id);

CREATE TABLE mvp.preference_choice (
  participant_id uuid NOT NULL REFERENCES mvp.preference_submission (participant_id) ON DELETE CASCADE,
  event_id uuid NOT NULL,
  rank integer NOT NULL CHECK (rank BETWEEN 1 AND 6),
  topic_id uuid NOT NULL,
  PRIMARY KEY (participant_id, rank),
  UNIQUE (participant_id, topic_id),
  FOREIGN KEY (event_id, topic_id) REFERENCES mvp.topic (event_id, id) ON DELETE RESTRICT
);

CREATE TABLE mvp.allocation_run (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES mvp.event (id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version >= 1),
  status text NOT NULL CHECK (status IN ('draft', 'published', 'superseded')),
  algorithm text NOT NULL,
  seed text NOT NULL CHECK (char_length(seed) BETWEEN 1 AND 64),
  input_fingerprint text NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  diagnostics jsonb NOT NULL DEFAULT '[]'::jsonb,
  duration_ms integer NOT NULL DEFAULT 0,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  published_by text,
  UNIQUE (event_id, version),
  UNIQUE (event_id, id)
);
CREATE UNIQUE INDEX allocation_run_one_published ON mvp.allocation_run (event_id) WHERE status = 'published';

CREATE TABLE mvp.assignment (
  run_id uuid NOT NULL,
  event_id uuid NOT NULL,
  participant_id uuid NOT NULL,
  session_id uuid NOT NULL,
  slot_id uuid NOT NULL,
  topic_id uuid NOT NULL,
  preference_rank integer CHECK (preference_rank IS NULL OR preference_rank BETWEEN 1 AND 6),
  source text NOT NULL CHECK (source IN ('preference', 'fill', 'manual')),
  PRIMARY KEY (run_id, participant_id, slot_id),
  UNIQUE (run_id, participant_id, topic_id),
  FOREIGN KEY (event_id, run_id) REFERENCES mvp.allocation_run (event_id, id) ON DELETE CASCADE,
  FOREIGN KEY (event_id, participant_id) REFERENCES mvp.participant (event_id, id) ON DELETE CASCADE,
  FOREIGN KEY (event_id, session_id) REFERENCES mvp.session (event_id, id) ON DELETE RESTRICT
);
CREATE INDEX assignment_session_idx ON mvp.assignment (run_id, session_id);

CREATE TABLE mvp.ticket (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES mvp.event (id) ON DELETE CASCADE,
  participant_id uuid NOT NULL,
  token_hash bytea NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  FOREIGN KEY (event_id, participant_id) REFERENCES mvp.participant (event_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX ticket_one_active ON mvp.ticket (event_id, participant_id) WHERE revoked_at IS NULL;

CREATE TABLE mvp.admission (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES mvp.event (id) ON DELETE CASCADE,
  participant_id uuid NOT NULL,
  ticket_id uuid REFERENCES mvp.ticket (id) ON DELETE SET NULL,
  kind text NOT NULL CHECK (kind IN ('entry', 'reentry')),
  method text NOT NULL CHECK (method IN ('qr', 'manual')),
  actor text NOT NULL,
  admitted_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (event_id, participant_id) REFERENCES mvp.participant (event_id, id) ON DELETE CASCADE
);
-- First admission is unique per participant: concurrent duplicate scans cannot
-- both insert an entry row.
CREATE UNIQUE INDEX admission_one_entry ON mvp.admission (event_id, participant_id) WHERE kind = 'entry';

CREATE TABLE mvp.reentry_grant (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES mvp.event (id) ON DELETE CASCADE,
  participant_id uuid NOT NULL,
  granted_by text NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  consumed_at timestamptz,
  FOREIGN KEY (event_id, participant_id) REFERENCES mvp.participant (event_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX reentry_grant_one_open ON mvp.reentry_grant (event_id, participant_id) WHERE consumed_at IS NULL;

-- Minimal audit trail: action names and counts only, never participant data.
CREATE TABLE mvp.audit_log (
  id bigserial PRIMARY KEY,
  event_id uuid REFERENCES mvp.event (id) ON DELETE CASCADE,
  actor text NOT NULL,
  action text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
