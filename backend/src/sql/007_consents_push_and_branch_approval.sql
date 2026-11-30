-- 007: consent evidence, branch approval lifecycle, and push delivery queue.
ALTER TABLE branches DROP CONSTRAINT IF EXISTS branches_status_check;
ALTER TABLE branches ADD CONSTRAINT branches_status_check
  CHECK (status IN ('pending','active','inactive','suspended','rejected'));
ALTER TABLE branches ALTER COLUMN status SET DEFAULT 'pending';
ALTER TABLE branches ADD COLUMN IF NOT EXISTS contact_email TEXT;
ALTER TABLE branches ADD COLUMN IF NOT EXISTS contact_phone TEXT;
ALTER TABLE branches ADD COLUMN IF NOT EXISTS description TEXT;

CREATE TABLE IF NOT EXISTS user_consents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  consent_type TEXT NOT NULL CHECK (consent_type IN ('terms','privacy')),
  document_version TEXT NOT NULL CHECK (length(btrim(document_version)) BETWEEN 1 AND 80),
  accepted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ip_address INET,
  user_agent TEXT,
  UNIQUE(user_id, consent_type, document_version)
);
CREATE INDEX IF NOT EXISTS user_consents_user_idx ON user_consents(user_id, accepted_at DESC);

CREATE TABLE IF NOT EXISTS push_notification_queue (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  notification_id UUID NOT NULL UNIQUE REFERENCES notifications(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','sent','failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  queued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS push_notification_queue_pending_idx
  ON push_notification_queue(status, queued_at) WHERE status IN ('pending','failed');

CREATE OR REPLACE FUNCTION enqueue_push_notification()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.status = 'sent' AND NEW.channel IN ('in_app','push') THEN
    INSERT INTO push_notification_queue(notification_id)
    VALUES (NEW.id) ON CONFLICT(notification_id) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS notifications_enqueue_push ON notifications;
CREATE TRIGGER notifications_enqueue_push
AFTER INSERT ON notifications
FOR EACH ROW EXECUTE FUNCTION enqueue_push_notification();
