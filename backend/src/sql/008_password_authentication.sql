-- 008: Password-based authentication with OTP limited to phone verification and recovery.
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT;
ALTER TABLE auth_otps ADD COLUMN IF NOT EXISTS purpose TEXT NOT NULL DEFAULT 'phone_verification';
ALTER TABLE auth_otps ADD CONSTRAINT auth_otps_purpose_check
  CHECK (purpose IN ('phone_verification','password_reset'));
CREATE INDEX IF NOT EXISTS auth_otps_phone_purpose_created_idx
  ON auth_otps(phone_e164,purpose,created_at DESC);
