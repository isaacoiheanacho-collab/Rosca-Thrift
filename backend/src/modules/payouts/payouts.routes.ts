import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { withTransaction } from '../../db';
import { AppError } from '../../errors/AppError';
import { calculatePayout } from './payout-calculator';
import { requireAuth } from '../auth/auth.middleware';

const router = Router();
const intentSchema = z.object({
  tenantId: z.string().uuid(),
  collectionPosition: z.number().int().positive(),
}).strict();
const statusSchema = z.object({
  status: z.enum(['approved', 'paid', 'failed', 'reversed']),
  paymentProvider: z.string().trim().min(2).max(80).optional(),
  paymentReference: z.string().trim().min(3).max(160).optional(),
}).strict();
const asyncRoute = (fn: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) => { void fn(req, res).catch(next); };

async function assertBranchAccess(tx: import('pg').PoolClient, branchId: string, userId: string, role: string) {
  if (role !== 'BRANCH_ADMIN') {
    throw new AppError({ code: 'BRANCH_ADMIN_REQUIRED', httpStatus: 403, message: 'Only the Branch Admin can manage community payouts' });
  }
  const access = await tx.query(
    "SELECT 1 FROM branch_admins WHERE branch_id = $1 AND user_id = $2 AND status = 'active'",
    [branchId, userId],
  );
  if (!access.rowCount) throw new AppError({ code: 'BRANCH_FORBIDDEN', httpStatus: 403, message: 'You cannot manage payouts for this branch' });
}

router.post('/intents', requireAuth, asyncRoute(async (req, res) => {
  const input = intentSchema.parse(req.body);
  const intent = await withTransaction(async (tx) => {
    const tenantResult = await tx.query<{
      id:string;branch_id:string;capacity:number;status:string;configuration_id:string;
    }>('SELECT id, branch_id, capacity, status, configuration_id FROM tenants WHERE id = $1 FOR UPDATE', [input.tenantId]);
    const tenant = tenantResult.rows[0];
    if (!tenant) throw new AppError({ code: 'TENANT_NOT_FOUND', httpStatus: 404, message: 'Circle group not found' });
    await assertBranchAccess(tx, tenant.branch_id, req.auth!.userId, req.auth!.role);
    if (tenant.status !== 'active') throw new AppError({ code: 'TENANT_NOT_ACTIVE', httpStatus: 409, message: 'Payouts can only be prepared for an active circle group' });
    if (input.collectionPosition > tenant.capacity) throw new AppError({ code: 'INVALID_PAYOUT_POSITION', httpStatus: 400, message: 'Payout position exceeds this circle configured capacity' });

    const configResult = await tx.query<{contribution_amount_pence:string;collection_positions:number;maintenance_fee_bps:number}>(
      'SELECT contribution_amount_pence, collection_positions, maintenance_fee_bps FROM circle_configurations WHERE id = $1',
      [tenant.configuration_id],
    );
    const config = configResult.rows[0];
    if (!config || input.collectionPosition > config.collection_positions) {
      throw new AppError({ code: 'INVALID_PAYOUT_POSITION', httpStatus: 400, message: 'Payout position is not configured for this circle' });
    }
    const periodResult = await tx.query<{id:string;status:string}>(
      'SELECT id, status FROM contribution_periods WHERE tenant_id = $1 AND period_number = $2 FOR UPDATE',
      [tenant.id, input.collectionPosition],
    );
    const period = periodResult.rows[0];
    if (!period || !['open', 'completed'].includes(period.status)) {
      throw new AppError({ code: 'COLLECTION_NOT_READY', httpStatus: 409, message: 'The matching contribution period is not ready for payout' });
    }
    const paidContributions = await tx.query<{count:number}>(
      "SELECT COUNT(DISTINCT tenant_member_id)::int AS count FROM contributions WHERE period_id = $1 AND status = 'reconciled'",
      [period.id],
    );
    if (paidContributions.rows[0].count !== tenant.capacity) {
      throw new AppError({ code: 'COLLECTION_INCOMPLETE', httpStatus: 409, message: 'All configured member contributions must be reconciled before payout' });
    }
    const recipient = await tx.query<{id:string}>(
      `SELECT id FROM tenant_members WHERE tenant_id = $1 AND position = $2
       AND registration_status = 'registered' AND onboarding_status = 'approved'
       AND verification_status = 'approved'`,
      [tenant.id, input.collectionPosition],
    );
    if (!recipient.rowCount) throw new AppError({ code: 'PAYOUT_RECIPIENT_UNVERIFIED', httpStatus: 409, message: 'The member assigned to this payout position is not verified' });

    const calculation = calculatePayout({
      contributionAmountPence: BigInt(config.contribution_amount_pence),
      configuredCapacity: tenant.capacity,
      collectionPosition: input.collectionPosition,
      platformFeeBps: BigInt(config.maintenance_fee_bps),
    });
    const idempotencyKey = `payout:${tenant.id}:${input.collectionPosition}`;
    const created = await tx.query(
      `INSERT INTO payout_intents
        (tenant_id, collection_position, recipient_member_id, gross_pool_pence,
         tvc_adjustment_pence, amount_after_tvc_pence, platform_fee_bps,
         platform_fee_pence, net_payout_pence, idempotency_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id, tenant_id, collection_position, recipient_member_id,
         gross_pool_pence, tvc_adjustment_pence, amount_after_tvc_pence,
         platform_fee_bps, platform_fee_pence, net_payout_pence, status, created_at`,
      [tenant.id, input.collectionPosition, recipient.rows[0].id,
       calculation.grossPoolPence.toString(), calculation.tvcAdjustmentPence.toString(),
       calculation.amountAfterTvcPence.toString(), Number(calculation.platformFeeBps),
       calculation.platformFeePence.toString(), calculation.netPayoutPence.toString(), idempotencyKey],
    );
    if (!created.rowCount) {
      const existing = await tx.query(
        'SELECT id, tenant_id, collection_position, recipient_member_id, gross_pool_pence, tvc_adjustment_pence, amount_after_tvc_pence, platform_fee_bps, platform_fee_pence, net_payout_pence, status, created_at FROM payout_intents WHERE idempotency_key = $1',
        [idempotencyKey],
      );
      return existing.rows[0];
    }
    return created.rows[0];
  });
  res.status(201).json({ ok: true, data: intent });
}));

router.patch('/intents/:intentId/status', requireAuth, asyncRoute(async (req, res) => {
  const intentId = z.string().uuid().parse(req.params.intentId);
  const input = statusSchema.parse(req.body);
  const updated = await withTransaction(async (tx) => {
    const found = await tx.query<{
      id:string;tenant_id:string;branch_id:string;status:string;net_payout_pence:string;capacity:number;
      platform_fee_pence:string;recipient_member_id:string;renewed_to_tenant_id:string|null;
    }>(
      `SELECT pi.id, pi.tenant_id, t.branch_id, t.capacity, pi.status, pi.net_payout_pence,
              pi.platform_fee_pence, pi.recipient_member_id, t.renewed_to_tenant_id
       FROM payout_intents pi JOIN tenants t ON t.id = pi.tenant_id
       WHERE pi.id = $1 FOR UPDATE OF pi, t`,
      [intentId],
    );
    const intent = found.rows[0];
    if (!intent) throw new AppError({ code: 'PAYOUT_INTENT_NOT_FOUND', httpStatus: 404, message: 'Payout intent not found' });
    await assertBranchAccess(tx, intent.branch_id, req.auth!.userId, req.auth!.role);

    const allowed =
      (input.status === 'approved' && ['pending', 'failed', 'reversed'].includes(intent.status)) ||
      (input.status === 'failed' && ['pending', 'approved'].includes(intent.status)) ||
      (input.status === 'paid' && intent.status === 'approved') ||
      (input.status === 'reversed' && intent.status === 'paid');
    if (!allowed) throw new AppError({ code: 'INVALID_PAYOUT_TRANSITION', httpStatus: 409, message: `Cannot move payout from ${intent.status} to ${input.status}` });
    if (input.status === 'reversed' && intent.renewed_to_tenant_id) {
      throw new AppError({ code: 'RENEWED_CYCLE_EXISTS', httpStatus: 409, message: 'A payout cannot be reversed after the circle has renewed; resolve the new cycle separately' });
    }
    if (input.status === 'approved' || input.status === 'paid') {
      const feePayment = await tx.query<{status:string}>(
        'SELECT status FROM platform_maintenance_fee_payments WHERE payout_intent_id = $1 FOR UPDATE',
        [intentId],
      );
      if (BigInt(intent.platform_fee_pence) > 0n && (!feePayment.rowCount || feePayment.rows[0].status !== 'approved')) {
        throw new AppError({ code: 'PLATFORM_FEE_NOT_APPROVED', httpStatus: 409, message: 'Super Admin must approve the platform maintenance-fee payment before the saver payout can be approved or released' });
      }
    }
    if (input.status === 'paid' && !input.paymentReference) {
      throw new AppError({ code: 'PAYMENT_REFERENCE_REQUIRED', httpStatus: 400, message: 'A payment reference is required to confirm payout' });
    }
    if (input.status === 'paid') {
      const payoutRow = await tx.query<{id:string}>('SELECT id FROM payouts WHERE payout_intent_id = $1 FOR UPDATE', [intentId]);
      if (!payoutRow.rowCount) throw new AppError({ code: 'PAYOUT_RECORD_MISSING', httpStatus: 409, message: 'The payout must be approved before it can be paid' });
      const receipt = await tx.query('SELECT id FROM receipts WHERE payout_id = $1 LIMIT 1', [payoutRow.rows[0].id]);
      if (!receipt.rowCount) throw new AppError({ code: 'PAYOUT_RECEIPT_REQUIRED', httpStatus: 409, message: 'Upload proof of saver payment before confirming the payout' });
    }

    const result = await tx.query(
      'UPDATE payout_intents SET status = $1, approved_at = CASE WHEN $1 = \'approved\' THEN COALESCE(approved_at, NOW()) ELSE approved_at END WHERE id = $2 RETURNING id, tenant_id, collection_position, recipient_member_id, gross_pool_pence, tvc_adjustment_pence, amount_after_tvc_pence, platform_fee_bps, platform_fee_pence, net_payout_pence, status, approved_at, created_at',
      [input.status, intentId],
    );

    await tx.query(
      `INSERT INTO lifecycle_events
        (branch_id, tenant_id, actor_user_id, entity_type, entity_id, event_type, previous_state, new_state, metadata)
       VALUES ($1, $2, $3, 'payout_intent', $4, 'payout_status_changed', $5, $6, $7::jsonb)`,
      [intent.branch_id, intent.tenant_id, req.auth!.userId,
       intent.id, intent.status, input.status,
       JSON.stringify({
         collectionPosition: result.rows[0].collection_position,
         netPayoutPence: intent.net_payout_pence
       })],
    );

    if (input.status === 'approved') {
      await tx.query(
        `INSERT INTO payouts (payout_intent_id, status)
         VALUES ($1, 'pending')
         ON CONFLICT (payout_intent_id) DO UPDATE SET status = 'pending'`,
        [intentId],
      );
    }
    if (input.status === 'paid' || input.status === 'failed') {
      await tx.query(
        `INSERT INTO payouts (payout_intent_id, status, payment_provider, payment_reference, paid_at)
         VALUES ($1, $2, $3, $4, CASE WHEN $2 = 'paid' THEN NOW() ELSE NULL END)
         ON CONFLICT (payout_intent_id) DO UPDATE SET
           status = EXCLUDED.status, payment_provider = EXCLUDED.payment_provider,
           payment_reference = EXCLUDED.payment_reference, paid_at = EXCLUDED.paid_at`,
        [intentId, input.status, input.paymentProvider ?? null, input.paymentReference ?? null],
      );
    }
    if (input.status === 'paid') {
      // Release the next collection period only after the payout is marked paid.
      await tx.query(
        `UPDATE contribution_periods SET status = 'open'
         WHERE tenant_id = $1 AND period_number = $2 AND status = 'scheduled'
           AND EXISTS (SELECT 1 FROM payout_intents WHERE tenant_id = $1 AND collection_position = $3 AND status = 'paid')`,
        [intent.tenant_id, Number(result.rows[0].collection_position) + 1, result.rows[0].collection_position],
      );
      await tx.query(
        `INSERT INTO ledger_transactions
          (branch_id, tenant_id, transaction_type, amount_pence, reference_type, reference_id, external_reference, status)
         VALUES ($1, $2, 'payout_paid', $3, 'payout_intent', $4, $5, 'recorded')`,
        [intent.branch_id, intent.tenant_id, (-BigInt(intent.net_payout_pence)).toString(), intent.id, input.paymentReference],
      );
      await tx.query(
        `INSERT INTO notifications (user_id, tenant_id, channel, notification_type, payload, status, sent_at)
         SELECT user_id, $1, 'in_app', 'payout.paid', $2::jsonb, 'sent', NOW()
         FROM tenant_members WHERE id = $3`,
        [intent.tenant_id, JSON.stringify({ payoutIntentId: intent.id, netPayoutPence: intent.net_payout_pence, paymentReference: input.paymentReference }), intent.recipient_member_id],
      );
      const paidCount = await tx.query<{count:number}>(
        "SELECT COUNT(*)::int AS count FROM payout_intents WHERE tenant_id = $1 AND status = 'paid'",
        [intent.tenant_id],
      );
      if (paidCount.rows[0].count === intent.capacity) {
        await tx.query("UPDATE tenants SET status = 'completed' WHERE id = $1 AND status = 'active'", [intent.tenant_id]);
        await tx.query(
          `INSERT INTO lifecycle_events
            (branch_id, tenant_id, actor_user_id, entity_type, entity_id, event_type, previous_state, new_state, metadata)
           VALUES ($1, $2, $3, 'tenant', $2, 'tenure_completed', 'active', 'completed', $4::jsonb)`,
          [intent.branch_id, intent.tenant_id, req.auth!.userId, JSON.stringify({ paidPositions: paidCount.rows[0].count })],
        );
        await tx.query("UPDATE tenants SET status = 'renewal_voting' WHERE id = $1 AND status = 'completed'", [intent.tenant_id]);
        await tx.query(
          `INSERT INTO notifications (user_id, tenant_id, channel, notification_type, payload, status, sent_at)
           SELECT user_id, $1, 'in_app', 'tenant.renewal_vote_requested', $2::jsonb, 'sent', NOW()
           FROM tenant_members WHERE tenant_id = $1 AND registration_status = 'registered'`,
          [intent.tenant_id, JSON.stringify({ tenantId: intent.tenant_id, voteOptions: ['continue', 'end'] })],
        );
        await tx.query(
          `INSERT INTO lifecycle_events
            (branch_id, tenant_id, actor_user_id, entity_type, entity_id, event_type, previous_state, new_state)
           VALUES ($1, $2, $3, 'tenant', $2, 'renewal_voting_opened', 'completed', 'renewal_voting')`,
          [intent.branch_id, intent.tenant_id, req.auth!.userId],
        );
      }
    }
    if (input.status === 'reversed') {
      await tx.query("UPDATE payouts SET status = 'reversed' WHERE payout_intent_id = $1", [intentId]);
      await tx.query("UPDATE ledger_transactions SET status = 'reversed' WHERE reference_type = 'payout_intent' AND reference_id = $1", [intentId]);
      await tx.query(
        `INSERT INTO ledger_transactions
          (branch_id, tenant_id, transaction_type, amount_pence, reference_type, reference_id, external_reference, status)
         VALUES ($1, $2, 'payout_reversal', $3, 'payout_intent', $4, $5, 'recorded')`,
        [intent.branch_id, intent.tenant_id, BigInt(intent.net_payout_pence).toString(), intent.id, input.paymentReference ?? null],
      );
      if (BigInt(intent.platform_fee_pence) > 0n) {
        await tx.query(
          `INSERT INTO ledger_transactions
            (branch_id, tenant_id, transaction_type, amount_pence, reference_type, reference_id, external_reference, status)
           VALUES ($1, $2, 'platform_fee_reversal', $3, 'payout_intent', $4, $5, 'recorded')`,
          [intent.branch_id, intent.tenant_id, BigInt(intent.platform_fee_pence).toString(), intent.id, input.paymentReference ?? null],
        );
      }
      await tx.query("UPDATE tenants SET status = 'active' WHERE id = $1 AND status IN ('completed', 'renewal_voting')", [intent.tenant_id]);
      await tx.query('DELETE FROM tenant_renewal_votes WHERE tenant_id = $1', [intent.tenant_id]);
      await tx.query(
        `INSERT INTO lifecycle_events
          (branch_id, tenant_id, actor_user_id, entity_type, entity_id, event_type, previous_state, new_state)
         VALUES ($1, $2, $3, 'tenant', $2, 'payout_reversed', 'completed', 'active')`,
        [intent.branch_id, intent.tenant_id, req.auth!.userId],
      );
    }
    return result.rows[0];
  });
  res.json({ ok: true, data: updated });
}));

export { router as payoutsRoutes };
