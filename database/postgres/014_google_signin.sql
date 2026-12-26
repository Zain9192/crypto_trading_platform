-- "Continue with Google": the Google account's stable subject id ("sub") linked to a user.
-- Google-only users have no usable password (password_hash holds a non-bcrypt marker).
ALTER TABLE users ADD COLUMN IF NOT EXISTS google_sub VARCHAR(255);
CREATE UNIQUE INDEX IF NOT EXISTS uq_users_google_sub ON users (google_sub) WHERE google_sub IS NOT NULL;
