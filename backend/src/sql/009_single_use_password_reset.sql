-- 009: Make verified password-reset grants single-use.
CREATE TABLE auth_password_resets (
  token_hash CHAR(64) PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX auth_password_resets_user_idx ON auth_password_resets(user_id, expires_at DESC);
