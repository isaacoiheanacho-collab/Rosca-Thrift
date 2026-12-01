-- 007: A payout row must be creatable before a receipt can be uploaded.
-- The receipt/fee gate belongs on the transition to paid, not on payout INSERT.
DROP TRIGGER IF EXISTS payout_insert_requires_approved_platform_fee ON payouts;
DROP TRIGGER IF EXISTS payout_requires_approved_platform_fee ON payouts;

CREATE TRIGGER payout_requires_approved_platform_fee
BEFORE UPDATE OF status ON payouts
FOR EACH ROW
EXECUTE FUNCTION require_approved_platform_fee_before_payout();
