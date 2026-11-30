-- 006: Renewal voting and browser push subscriptions.
ALTER TABLE tenants DROP CONSTRAINT IF EXISTS tenants_status_check;
ALTER TABLE tenants
  ADD CONSTRAINT tenants_status_check
  CHECK (status IN ('filling','awaiting_verification','active','completed','renewal_voting','ended','suspended','cancelled'));

ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS renewal_deadline_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS renewed_from_tenant_id UUID REFERENCES tenants(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS renewed_to_tenant_id UUID REFERENCES tenants(id) ON DELETE RESTRICT;

CREATE UNIQUE INDEX IF NOT EXISTS tenants_renewed_from_unique
  ON tenants(renewed_from_tenant_id) WHERE renewed_from_tenant_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS tenant_renewal_votes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  tenant_member_id UUID NOT NULL,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  vote TEXT NOT NULL CHECK (vote IN ('continue','end')),
  voted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (tenant_member_id, tenant_id)
    REFERENCES tenant_members(id, tenant_id) ON DELETE RESTRICT,
  UNIQUE (tenant_id, user_id),
  UNIQUE (tenant_id, tenant_member_id)
);
CREATE INDEX IF NOT EXISTS tenant_renewal_votes_tenant_idx
  ON tenant_renewal_votes(tenant_id, voted_at);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  expiration_time BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS push_subscriptions_user_idx
  ON push_subscriptions(user_id, created_at DESC);

-- Existing fully paid cycles are also eligible to enter the member vote.
WITH newly_opened AS (
  UPDATE tenants t
  SET status = 'renewal_voting'
  WHERE t.status = 'completed'
    AND (SELECT COUNT(*) FROM payout_intents pi
         WHERE pi.tenant_id = t.id AND pi.status = 'paid') = t.capacity
  RETURNING t.id
)
INSERT INTO notifications(user_id,tenant_id,channel,notification_type,payload,status,sent_at)
SELECT tm.user_id, n.id, 'in_app', 'tenant.renewal_vote_requested',
       jsonb_build_object('tenantId', n.id, 'voteOptions', jsonb_build_array('continue','end')),
       'sent', NOW()
FROM newly_opened n
JOIN tenant_members tm ON tm.tenant_id = n.id AND tm.registration_status = 'registered';
