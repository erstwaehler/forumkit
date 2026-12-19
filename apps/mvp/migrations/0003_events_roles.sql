-- FK-MVP-002: several events per installation, organizations as the owner of
-- events, Info Point access, optional name collection and no per-school
-- market slots. This is multi-event, not multi-tenant isolation: one database
-- and one operator; access is scoped by membership and checked server-side.

CREATE TABLE mvp.organization (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- owner: sees and manages every event of the organization, may delete events
-- and manage event teams. member: may create events and sees only events
-- with an explicit event membership.
CREATE TABLE mvp.org_membership (
  organization_id uuid NOT NULL REFERENCES mvp.organization (id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES auth."user" ("id") ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('owner', 'member')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id)
);
CREATE INDEX org_membership_user_idx ON mvp.org_membership (user_id);

ALTER TABLE mvp.event ADD COLUMN organization_id uuid REFERENCES mvp.organization (id) ON DELETE RESTRICT;

-- Existing installations: move every event into one default organization and
-- make their organizers its owners.
INSERT INTO mvp.organization (slug, name)
  SELECT 'standard', 'Standard-Organisation' WHERE EXISTS (SELECT 1 FROM mvp.event);

UPDATE mvp.event SET organization_id = (SELECT id FROM mvp.organization WHERE slug = 'standard')
  WHERE organization_id IS NULL;

INSERT INTO mvp.org_membership (organization_id, user_id, role)
  SELECT DISTINCT o.id, m.user_id, 'owner' FROM mvp.staff_membership m
  CROSS JOIN mvp.organization o WHERE o.slug = 'standard'
  ON CONFLICT DO NOTHING;

ALTER TABLE mvp.event ALTER COLUMN organization_id SET NOT NULL;
CREATE INDEX event_organization_idx ON mvp.event (organization_id);

ALTER TABLE mvp.event ADD COLUMN archived_at timestamptz;

-- Whether participant names are collected at all is an open privacy decision;
-- the default is off and participants are identified by an opaque reference.
ALTER TABLE mvp.event ADD COLUMN collect_names boolean NOT NULL DEFAULT false;

-- The political market is visited in mixed school groups during a free slot;
-- schools are no longer bound to one market slot.
ALTER TABLE mvp.school DROP COLUMN market_slot_id;

ALTER TABLE mvp.participant DROP CONSTRAINT participant_display_label_check;
ALTER TABLE mvp.participant ALTER COLUMN display_label DROP NOT NULL;
ALTER TABLE mvp.participant ADD CONSTRAINT participant_display_label_check
  CHECK (display_label IS NULL OR char_length(display_label) BETWEEN 1 AND 80);

ALTER TABLE mvp.invitation DROP CONSTRAINT invitation_kind_check;
ALTER TABLE mvp.invitation ADD CONSTRAINT invitation_kind_check
  CHECK (kind IN ('participant', 'scanner', 'infopoint'));

ALTER TABLE mvp.access_session DROP CONSTRAINT access_session_kind_check;
ALTER TABLE mvp.access_session ADD CONSTRAINT access_session_kind_check
  CHECK (kind IN ('participant', 'scanner', 'infopoint'));
