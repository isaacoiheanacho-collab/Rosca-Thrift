-- 010: Scope the branch KYC uniqueness rule to branch-admin records only.
DROP INDEX IF EXISTS kyc_records_branch_user_unique;
CREATE UNIQUE INDEX kyc_records_branch_user_unique
  ON kyc_records(branch_id,user_id)
  WHERE branch_id IS NOT NULL AND tenant_member_id IS NULL;
