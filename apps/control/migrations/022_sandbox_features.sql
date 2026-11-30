-- Sandbox features: run-as user, private registry images, pause / resume, port previews and an allow-list of
-- hosts for egress (with credentials the egress proxy adds for specific hosts, so the sandbox never sees them).

ALTER TABLE sandboxes DROP CONSTRAINT IF EXISTS sandboxes_status_check;
ALTER TABLE sandboxes ADD CONSTRAINT sandboxes_status_check
  CHECK (status IN ('starting','running','pausing','paused','resuming','stopping','stopped','expired','failed'));

-- The user commands run as (name, uid or uid:gid); NULL: the image's USER.
ALTER TABLE sandboxes ADD COLUMN run_as text;
-- Pulls a private image with this workspace registry credential.
ALTER TABLE sandboxes ADD COLUMN registry_credential_id text REFERENCES registry_credentials(id) ON DELETE SET NULL;
-- Ports that may be opened as private previews (https://sbx-<id>-<port>.<apps domain>).
ALTER TABLE sandboxes ADD COLUMN ports integer[] NOT NULL DEFAULT '{}';
-- Egress limited to these hosts (exact names or *.suffix) through the node's egress proxy; empty: no allow-list.
ALTER TABLE sandboxes ADD COLUMN allowed_hosts text[] NOT NULL DEFAULT '{}';
-- Encrypted JSON [{host, header, value}]: headers the egress proxy adds to requests to those hosts.
ALTER TABLE sandboxes ADD COLUMN egress_credentials_enc text;
-- The hosts that have credentials, for display (values never leave the database unencrypted).
ALTER TABLE sandboxes ADD COLUMN egress_credential_hosts text[] NOT NULL DEFAULT '{}';

-- Pause / resume: while paused the TTL clock stops; what was left of it is kept here.
ALTER TABLE sandboxes ADD COLUMN paused_at timestamptz;
ALTER TABLE sandboxes ADD COLUMN ttl_remaining_s integer;
ALTER TABLE sandboxes ADD COLUMN keep_home boolean NOT NULL DEFAULT true;
CREATE INDEX sandboxes_paused ON sandboxes(paused_at) WHERE status = 'paused';
