-- 007: A payout row must be creatable before a receipt can be uploaded.
-- The receipt/fee gate belongs on the transition to paid, not on payout INSERT.
--
-- The original 006 migration may already be recorded on databases where its
-- contents predate the fee-approval guard. Recreate the function here as well
-- so this migration is safe on those databases.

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

DROP TRIGGER IF EXISTS payout_insert_requires_approved_platform_fee ON payouts;
DROP TRIGGER IF EXISTS payout_requires_approved_platform_fee ON payouts;

CREATE TRIGGER payout_requires_approved_platform_fee
BEFORE UPDATE OF status ON payouts
FOR EACH ROW
EXECUTE FUNCTION require_approved_platform_fee_before_payout();
