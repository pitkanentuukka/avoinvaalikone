-- Per-recipient count of the emails a sign-up can trigger: a new
-- registration, or a repeat one re-sending the existing link. A registration
-- link is shared with a whole party, so without a limit it can be used to
-- mail the same address over and over.
--
-- Keyed by the SHA-256 of the trimmed, lower-cased address without its
-- +tag, so the address
-- itself isn't stored here, and rows older than a day are pruned on each use
-- (src/signupEmailQuota.js).

CREATE TABLE IF NOT EXISTS signup_email_quota (
  recipient_hash TEXT PRIMARY KEY,
  window_start   TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent           INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_signup_email_quota_window ON signup_email_quota (window_start);

INSERT INTO schema_migrations (version) VALUES (16)
  ON CONFLICT DO NOTHING;
