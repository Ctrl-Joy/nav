-- Repository polling: redeploy on new commits without the GitHub App (public repositories, other Git hosts).
-- The scheduler runs `git ls-remote` for the service's branch every git_poll_seconds and deploys a new head.
ALTER TABLE services ADD COLUMN git_poll_seconds integer CHECK (git_poll_seconds IS NULL OR git_poll_seconds BETWEEN 60 AND 86400);
ALTER TABLE services ADD COLUMN last_polled_sha text;
ALTER TABLE services ADD COLUMN last_polled_at timestamptz;
CREATE INDEX services_git_poll ON services(last_polled_at NULLS FIRST) WHERE git_poll_seconds IS NOT NULL;
