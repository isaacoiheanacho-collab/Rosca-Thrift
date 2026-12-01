-- 006: Explicit platform maintenance-fee payment and Super Admin approval.
-- Fees are paid by the Branch Admin to the platform account; approval unlocks the
-- corresponding saver payout. This replaces automatic fee withholding as a workflow.

CREATE TABLE IF NOT EXISTS platform_maintenance_account (
  id SMALLINT PRIMARY KEY CHECK (id = 1),
  bank_name TEXT NOT NULL CHECK (length(btrim(bank_name)) BETWEEN 2 AND 80),
  account_name TEXT NOT NULL CHECK (length(btrim(account_name)) BETWEEN 2 AND 160),
  sort_code_ciphertext TEXT NOT NULL,
  account_number_ciphertext TEXT NOT NULL,
  updated_by_user_id UUID REFERENCES users(id) ON DELETE RESTRICT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS platform_maintenance_fee_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payout_intent_id UUID NOT NULL UNIQUE REFERENCES payout_intents(id) ON DELETE RESTRICT,
  branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  amount_pence BIGINT NOT NULL CHECK (amount_pence > 0),
  transfer_reference TEXT NOT NULL CHECK (length(btrim(transfer_reference)) BETWEEN 3 AND 160),
  sender_name TEXT NOT NULL CHECK (length(btrim(sender_name)) BETWEEN 2 AND 200),
  storage_key TEXT NOT NULL UNIQUE,
  content_type TEXT NOT NULL CHECK (content_type IN ('application/pdf','image/jpeg','image/png')),
  submitted_by_user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','approved','rejected')),
  reviewed_by_user_id UUID REFERENCES users(id) ON DELETE RESTRICT,
  reviewed_at TIMESTAMPTZ,
  rejection_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT platform_fee_payment_amount_matches_payout
    CHECK (amount_pence > 0)
);

CREATE INDEX IF NOT EXISTS platform_fee_payments_status_created_idx
  ON platform_maintenance_fee_payments(status, created_at DESC);
CREATE INDEX IF NOT EXISTS platform_fee_payments_branch_idx
  ON platform_maintenance_fee_payments(branch_id, created_at DESC);

-- Prevent accidental modification of the financial amount or target after submission.
CREATE OR REPLACE FUNCTION protect_platform_fee_payment_terms()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.payout_intent_id IS DISTINCT FROM OLD.payout_intent_id
     OR NEW.branch_id IS DISTINCT FROM OLD.branch_id
     OR NEW.amount_pence IS DISTINCT FROM OLD.amount_pence
     THEN
    RAISE EXCEPTION 'Submitted platform fee payment terms are immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS platform_fee_payment_terms_immutable ON platform_maintenance_fee_payments;
CREATE TRIGGER platform_fee_payment_terms_immutable
BEFORE UPDATE ON platform_maintenance_fee_payments
FOR EACH ROW EXECUTE FUNCTION protect_platform_fee_payment_terms();

-- Database-level guard: no code path may mark a saver payout paid before the
-- matching platform maintenance-fee transfer has been approved by Super Admin.
CREATE OR REPLACE FUNCTION require_approved_platform_fee_before_payout()
RETURNS TRIGGER AS $$
DECLARE
  fee_amount BIGINT;
  fee_status TEXT;
  payout_row_id UUID;
  should_validate BOOLEAN := FALSE;
BEGIN
  IF NEW.status = 'paid' THEN
    IF TG_OP = 'INSERT' THEN
      should_validate := TRUE;
    ELSIF OLD.status IS DISTINCT FROM 'paid' THEN
      should_validate := TRUE;
    END IF;
  END IF;
  IF NOT should_validate THEN
    RETURN NEW;
  END IF;

  SELECT pi.platform_fee_pence, f.status, p.id
    INTO fee_amount, fee_status, payout_row_id
    FROM payout_intents pi
    LEFT JOIN platform_maintenance_fee_payments f ON f.payout_intent_id = pi.id
    LEFT JOIN payouts p ON p.payout_intent_id = pi.id
    WHERE pi.id = NEW.payout_intent_id;
  IF COALESCE(fee_amount, 0) > 0 AND fee_status IS DISTINCT FROM 'approved' THEN
    RAISE EXCEPTION 'Platform maintenance fee payment must be approved before saver payout'
      USING ERRCODE = '23514';
  END IF;
  IF payout_row_id IS NULL THEN
    RAISE EXCEPTION 'A payout record must exist before it can be marked paid'
      USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM receipts WHERE payout_id = payout_row_id) THEN
    RAISE EXCEPTION 'A saver payout receipt must exist before payout is marked paid'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS payout_requires_approved_platform_fee ON payouts;
DROP TRIGGER IF EXISTS payout_insert_requires_approved_platform_fee ON payouts;
CREATE TRIGGER payout_insert_requires_approved_platform_fee
BEFORE INSERT ON payouts
FOR EACH ROW EXECUTE FUNCTION require_approved_platform_fee_before_payout();
CREATE TRIGGER payout_requires_approved_platform_fee
BEFORE UPDATE OF status ON payouts
FOR EACH ROW EXECUTE FUNCTION require_approved_platform_fee_before_payout();

-- Protect payout_intents too, so no alternative API can bypass the fee and
-- saver-receipt gate by changing the intent status directly.
CREATE OR REPLACE FUNCTION require_approved_platform_fee_before_intent_paid()
RETURNS TRIGGER AS $$
DECLARE
  fee_status TEXT;
  payout_row_id UUID;
BEGIN
  IF NEW.status = 'paid' AND OLD.status IS DISTINCT FROM 'paid' THEN
    SELECT f.status, p.id INTO fee_status, payout_row_id
      FROM payout_intents pi
      LEFT JOIN platform_maintenance_fee_payments f ON f.payout_intent_id = pi.id
      LEFT JOIN payouts p ON p.payout_intent_id = pi.id
      WHERE pi.id = NEW.id;
    IF NEW.platform_fee_pence > 0 AND fee_status IS DISTINCT FROM 'approved' THEN
      RAISE EXCEPTION 'Platform maintenance fee payment must be approved before saver payout'
        USING ERRCODE = '23514';
    END IF;
    IF payout_row_id IS NULL OR NOT EXISTS (SELECT 1 FROM receipts WHERE payout_id = payout_row_id) THEN
      RAISE EXCEPTION 'A saver payout receipt must exist before payout is marked paid'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS payout_intent_requires_approved_platform_fee ON payout_intents;
CREATE TRIGGER payout_intent_requires_approved_platform_fee
BEFORE UPDATE OF status ON payout_intents
FOR EACH ROW EXECUTE FUNCTION require_approved_platform_fee_before_intent_paid();

-- Verify that a submitted payment is for the exact fee and branch on its payout.
CREATE OR REPLACE FUNCTION validate_platform_fee_payment()
RETURNS TRIGGER AS $$
DECLARE
  expected_fee BIGINT;
  expected_branch UUID;
BEGIN
  SELECT pi.platform_fee_pence, t.branch_id
    INTO expected_fee, expected_branch
    FROM payout_intents pi JOIN tenants t ON t.id = pi.tenant_id
    WHERE pi.id = NEW.payout_intent_id;
  IF expected_fee IS NULL OR expected_branch IS NULL THEN
    RAISE EXCEPTION 'Payout intent for platform fee payment does not exist';
  END IF;
  IF NEW.amount_pence <> expected_fee OR NEW.branch_id <> expected_branch THEN
    RAISE EXCEPTION 'Platform fee payment must match the payout fee and owning branch';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS platform_fee_payment_matches_payout ON platform_maintenance_fee_payments;
CREATE TRIGGER platform_fee_payment_matches_payout
BEFORE INSERT OR UPDATE ON platform_maintenance_fee_payments
FOR EACH ROW EXECUTE FUNCTION validate_platform_fee_payment();
