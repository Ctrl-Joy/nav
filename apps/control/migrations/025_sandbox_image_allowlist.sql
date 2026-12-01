-- Per-workspace sandbox image allowlist: repository prefixes a workspace admin adds through the API, on top of the
-- platform defaults and the operator's NAV_SANDBOX_IMAGES (NAV_SANDBOX_WORKSPACE_IMAGES=0 turns them off).
ALTER TABLE workspaces ADD COLUMN sandbox_image_prefixes text[] NOT NULL DEFAULT '{}';
