-- 011: Stable, human-readable branch/configuration/tenant contribution references.
-- Existing contribution references are retained; only new contributions receive the new format.

ALTER TABLE branches ADD COLUMN reference_code TEXT;
ALTER TABLE circle_configurations ADD COLUMN reference_code TEXT;
ALTER TABLE contributions ADD COLUMN bank_transaction_reference TEXT;

CREATE OR REPLACE FUNCTION reference_code_base(input TEXT)
RETURNS TEXT
LANGUAGE SQL
IMMUTABLE
AS $$
  SELECT upper(left(
    CASE
      WHEN (SELECT COUNT(*) FROM regexp_split_to_table(btrim(input), '[^[:alnum:]]+') AS parts(token)) > 1
        THEN (SELECT string_agg(left(token, 1), '') FROM regexp_split_to_table(btrim(input), '[^[:alnum:]]+') AS parts(token))
      ELSE regexp_replace(btrim(input), '[^[:alnum:]]', '', 'g')
    END,
    3
  ));
$$;

DO $$
DECLARE
  item RECORD;
  base_code TEXT;
  candidate TEXT;
  suffix INTEGER;
BEGIN
  FOR item IN SELECT id, slug FROM branches ORDER BY created_at, id LOOP
    base_code := COALESCE(NULLIF(reference_code_base(item.slug), ''), 'BRN');
    candidate := base_code;
    suffix := 2;
    WHILE EXISTS (SELECT 1 FROM branches WHERE reference_code = candidate) LOOP
      candidate := base_code || lpad(suffix::text, 2, '0');
      suffix := suffix + 1;
    END LOOP;
    UPDATE branches SET reference_code = candidate WHERE id = item.id;
  END LOOP;

  FOR item IN SELECT id, branch_id, name FROM circle_configurations ORDER BY created_at, id LOOP
    base_code := COALESCE(NULLIF(reference_code_base(item.name), ''), 'CFG');
    candidate := base_code;
    suffix := 2;
    WHILE EXISTS (
      SELECT 1 FROM circle_configurations
      WHERE branch_id = item.branch_id AND reference_code = candidate
    ) LOOP
      candidate := base_code || lpad(suffix::text, 2, '0');
      suffix := suffix + 1;
    END LOOP;
    UPDATE circle_configurations SET reference_code = candidate WHERE id = item.id;
  END LOOP;
END;
$$;

ALTER TABLE branches ALTER COLUMN reference_code SET NOT NULL;
ALTER TABLE circle_configurations ALTER COLUMN reference_code SET NOT NULL;
CREATE UNIQUE INDEX branches_reference_code_unique ON branches(reference_code);
CREATE UNIQUE INDEX circle_configurations_branch_reference_code_unique
  ON circle_configurations(branch_id, reference_code);

CREATE OR REPLACE FUNCTION assign_branch_reference_code()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  base_code TEXT;
  candidate TEXT;
  suffix INTEGER := 2;
BEGIN
  IF NEW.reference_code IS NOT NULL AND btrim(NEW.reference_code) <> '' THEN
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('branch-reference-code', 0));
  base_code := COALESCE(NULLIF(reference_code_base(NEW.slug), ''), 'BRN');
  candidate := base_code;
  WHILE EXISTS (SELECT 1 FROM branches WHERE reference_code = candidate) LOOP
    candidate := base_code || lpad(suffix::text, 2, '0');
    suffix := suffix + 1;
  END LOOP;
  NEW.reference_code := candidate;
  RETURN NEW;
END;
$$;

CREATE TRIGGER branches_assign_reference_code
BEFORE INSERT ON branches
FOR EACH ROW EXECUTE FUNCTION assign_branch_reference_code();

CREATE OR REPLACE FUNCTION assign_configuration_reference_code()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  base_code TEXT;
  candidate TEXT;
  suffix INTEGER := 2;
BEGIN
  IF NEW.reference_code IS NOT NULL AND btrim(NEW.reference_code) <> '' THEN
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('configuration-reference-code:' || NEW.branch_id::text, 0));
  base_code := COALESCE(NULLIF(reference_code_base(NEW.name), ''), 'CFG');
  candidate := base_code;
  WHILE EXISTS (
    SELECT 1 FROM circle_configurations
    WHERE branch_id = NEW.branch_id AND reference_code = candidate
  ) LOOP
    candidate := base_code || lpad(suffix::text, 2, '0');
    suffix := suffix + 1;
  END LOOP;
  NEW.reference_code := candidate;
  RETURN NEW;
END;
$$;

CREATE TRIGGER circle_configurations_assign_reference_code
BEFORE INSERT ON circle_configurations
FOR EACH ROW EXECUTE FUNCTION assign_configuration_reference_code();

CREATE OR REPLACE FUNCTION prevent_reference_code_changes()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.reference_code IS DISTINCT FROM OLD.reference_code THEN
    RAISE EXCEPTION 'Reference codes are immutable once assigned';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER branches_reference_code_immutable
BEFORE UPDATE ON branches
FOR EACH ROW EXECUTE FUNCTION prevent_reference_code_changes();

CREATE TRIGGER circle_configurations_reference_code_immutable
BEFORE UPDATE ON circle_configurations
FOR EACH ROW EXECUTE FUNCTION prevent_reference_code_changes();

-- Tenant sequence values are permanent identifiers and must never be recycled.
CREATE OR REPLACE FUNCTION prevent_tenant_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Circle tenants are retained as permanent records; cancel or archive instead of deleting';
END;
$$;

CREATE TRIGGER tenants_prevent_delete
BEFORE DELETE ON tenants
FOR EACH ROW EXECUTE FUNCTION prevent_tenant_delete();

CREATE OR REPLACE FUNCTION prevent_tenant_reference_identity_change()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.configuration_id IS DISTINCT FROM OLD.configuration_id
     OR NEW.branch_id IS DISTINCT FROM OLD.branch_id
     OR NEW.tenant_sequence IS DISTINCT FROM OLD.tenant_sequence THEN
    RAISE EXCEPTION 'Tenant reference identity is immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER tenants_reference_identity_immutable
BEFORE UPDATE ON tenants
FOR EACH ROW EXECUTE FUNCTION prevent_tenant_reference_identity_change();

CREATE OR REPLACE FUNCTION contribution_reference_for(
  p_tenant_id UUID,
  p_period_id UUID,
  p_tenant_member_id UUID
)
RETURNS TEXT
LANGUAGE SQL
STABLE
AS $$
  SELECT 'THRIFT-' || b.reference_code || '-' || cc.reference_code
    || '-T' || CASE WHEN t.tenant_sequence < 1000 THEN lpad(t.tenant_sequence::text, 3, '0') ELSE t.tenant_sequence::text END
    || '-P' || CASE WHEN cp.period_number < 100 THEN lpad(cp.period_number::text, 2, '0') ELSE cp.period_number::text END
    || '-M' || CASE WHEN tm.position < 100 THEN lpad(tm.position::text, 2, '0') ELSE tm.position::text END
  FROM tenants t
  JOIN branches b ON b.id = t.branch_id
  JOIN circle_configurations cc ON cc.id = t.configuration_id
  JOIN contribution_periods cp ON cp.tenant_id = t.id AND cp.id = p_period_id
  JOIN tenant_members tm ON tm.tenant_id = t.id AND tm.id = p_tenant_member_id
  WHERE t.id = p_tenant_id;
$$;

CREATE OR REPLACE FUNCTION set_contribution_payment_reference()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.payment_reference IS NULL OR btrim(NEW.payment_reference) = '' THEN
    NEW.payment_reference := contribution_reference_for(NEW.tenant_id, NEW.period_id, NEW.tenant_member_id);
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER contributions_set_payment_reference
BEFORE INSERT ON contributions
FOR EACH ROW EXECUTE FUNCTION set_contribution_payment_reference();

CREATE UNIQUE INDEX contributions_system_payment_reference_unique
  ON contributions(payment_reference)
  WHERE payment_reference ~ '^THRIFT-[A-Z0-9]+-[A-Z0-9]+-T[0-9]+-P[0-9]+-M[0-9]+$';
