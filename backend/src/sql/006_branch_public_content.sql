-- 006: Preserve the original branch landing-page content fields.
CREATE TABLE IF NOT EXISTS branch_public_content (
  branch_id UUID PRIMARY KEY REFERENCES branches(id) ON DELETE RESTRICT,
  about_text TEXT NOT NULL DEFAULT '',
  terms_text TEXT NOT NULL DEFAULT '',
  privacy_text TEXT NOT NULL DEFAULT '',
  updated_by_user_id UUID REFERENCES users(id) ON DELETE RESTRICT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
