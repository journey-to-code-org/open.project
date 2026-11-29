-- Session and link-code ids are now stored as SHA-256 of the raw value. Existing rows held raw ids,
-- so they are removed; users sign in once more and unused Discord link codes expire.
DELETE FROM sessions;
DELETE FROM discord_link_codes;
CREATE INDEX IF NOT EXISTS sessions_expires_at ON sessions (expires_at);
CREATE INDEX IF NOT EXISTS discord_link_codes_expires_at ON discord_link_codes (expires_at);
