-- FK-MVP-002b: discussions are planned jointly AFTER voting. Each allocation
-- run owns its plan (run_session: topic -> room -> round) and its
-- assignments. mvp.session keeps only optional organizer-fixed offerings
-- ("Feste Vorgaben") that the planner must respect.

-- How often a topic may be offered per event (1 = once; repeats are opt-in).
ALTER TABLE mvp.topic ADD COLUMN max_offerings integer NOT NULL DEFAULT 1
  CHECK (max_offerings BETWEEN 1 AND 10);

-- Rounds in which a room cannot be used.
CREATE TABLE mvp.room_unavailability (
  event_id uuid NOT NULL REFERENCES mvp.event (id) ON DELETE CASCADE,
  room_id uuid NOT NULL,
  slot_id uuid NOT NULL,
  PRIMARY KEY (room_id, slot_id),
  FOREIGN KEY (event_id, room_id) REFERENCES mvp.room (event_id, id) ON DELETE CASCADE,
  FOREIGN KEY (event_id, slot_id) REFERENCES mvp.time_slot (event_id, id) ON DELETE CASCADE
);

-- Optional soft limit of people at the political market per round, and the
-- solver policy (pending maintainer sign-off; lexicographic by default).
ALTER TABLE mvp.event ADD COLUMN market_capacity integer CHECK (market_capacity IS NULL OR market_capacity BETWEEN 1 AND 100000);
ALTER TABLE mvp.event ADD COLUMN solver_policy text NOT NULL DEFAULT 'lexicographic'
  CHECK (solver_policy IN ('lexicographic', 'weighted'));
ALTER TABLE mvp.event ADD COLUMN rank_weights integer[] NOT NULL DEFAULT '{10,6,3,2,1,1}';

ALTER TABLE mvp.allocation_run ADD COLUMN plan_summary jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE mvp.run_session (
  run_id uuid NOT NULL,
  event_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  topic_id uuid NOT NULL,
  room_id uuid NOT NULL,
  slot_id uuid NOT NULL,
  capacity integer NOT NULL CHECK (capacity BETWEEN 1 AND 5000),
  source text NOT NULL CHECK (source IN ('solver', 'fixed', 'manual')),
  PRIMARY KEY (run_id, id),
  UNIQUE (run_id, room_id, slot_id),
  FOREIGN KEY (event_id, run_id) REFERENCES mvp.allocation_run (event_id, id) ON DELETE CASCADE,
  FOREIGN KEY (event_id, topic_id) REFERENCES mvp.topic (event_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (event_id, room_id) REFERENCES mvp.room (event_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (event_id, slot_id) REFERENCES mvp.time_slot (event_id, id) ON DELETE RESTRICT
);

-- Existing runs keep their (manually planned) discussions as their own plan.
INSERT INTO mvp.run_session (run_id, event_id, id, topic_id, room_id, slot_id, capacity, source)
  SELECT DISTINCT r.id, s.event_id, s.id, s.topic_id, s.room_id, s.slot_id, s.capacity, 'manual'
  FROM mvp.allocation_run r JOIN mvp.session s ON s.event_id = r.event_id;

ALTER TABLE mvp.assignment DROP CONSTRAINT assignment_event_id_session_id_fkey;
ALTER TABLE mvp.assignment ADD CONSTRAINT assignment_run_session_fkey
  FOREIGN KEY (run_id, session_id) REFERENCES mvp.run_session (run_id, id) ON DELETE CASCADE;
