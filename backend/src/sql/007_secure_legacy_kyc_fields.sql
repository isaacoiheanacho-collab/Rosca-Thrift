-- 007: Secure legacy KYC fields used by the original Saver and Branch Admin journeys.
ALTER TABLE kyc_records
  ADD COLUMN IF NOT EXISTS branch_id UUID REFERENCES branches(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS legal_name TEXT,
  ADD COLUMN IF NOT EXISTS account_name TEXT,
  ADD COLUMN IF NOT EXISTS bank_name TEXT,
  ADD COLUMN IF NOT EXISTS sort_code_ciphertext TEXT,
  ADD COLUMN IF NOT EXISTS account_number_ciphertext TEXT,
  ADD COLUMN IF NOT EXISTS selfie_storage_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS kyc_records_branch_user_unique
  ON kyc_records(branch_id,user_id)
  WHERE branch_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS kyc_records_branch_status_idx
  ON kyc_records(branch_id,status)
  WHERE branch_id IS NOT NULL;
