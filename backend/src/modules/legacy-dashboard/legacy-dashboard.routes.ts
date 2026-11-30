import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { pool } from '../../db';
import { AppError } from '../../errors/AppError';
import { requireAuth } from '../auth/auth.middleware';

const router = Router();
const asyncRoute = (fn: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) => { void fn(req, res).catch(next); };

async function branchForUser(req: Request): Promise<string> {
  if (req.auth!.role === 'SUPER_ADMIN') {
    const requested = req.query.branchId ? z.string().uuid().parse(req.query.branchId) : null;
    if (requested) return requested;
    throw new AppError({ code: 'BRANCH_ID_REQUIRED', httpStatus: 400, message: 'A branchId is required for this platform administrator request' });
  }
  const requested = req.query.branchId ? z.string().uuid().parse(req.query.branchId) : null;
  const result = requested
    ? await pool.query("SELECT branch_id FROM branch_admins WHERE branch_id=$1 AND user_id=$2 AND status='active'", [requested, req.auth!.userId])
    : await pool.query("SELECT branch_id FROM branch_admins WHERE user_id=$1 AND status='active' ORDER BY created_at LIMIT 1", [req.auth!.userId]);
  if (!result.rowCount) throw new AppError({ code: 'BRANCH_FORBIDDEN', httpStatus: 403, message: 'No active branch administration is assigned to this account' });
  return result.rows[0].branch_id;
}

router.get('/branch-admin/stats', requireAuth, asyncRoute(async (req, res) => {
  const branchId = await branchForUser(req);
  const configurationId = req.query.configurationId ? z.string().uuid().parse(req.query.configurationId) : null;
  const [tenants, members, kyc, contributions, payouts] = await Promise.all([
    pool.query(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER(WHERE status='active')::int AS active
      FROM tenants WHERE branch_id=$1 AND ($2::uuid IS NULL OR configuration_id=$2)`, [branchId, configurationId]),
    pool.query(`SELECT COUNT(*)::int AS total FROM tenant_members tm JOIN tenants t ON t.id=tm.tenant_id
      WHERE t.branch_id=$1 AND tm.registration_status='registered' AND ($2::uuid IS NULL OR t.configuration_id=$2)`, [branchId, configurationId]),
    pool.query(`SELECT COUNT(*)::int AS pending FROM kyc_records kr JOIN tenant_members tm ON tm.id=kr.tenant_member_id
      JOIN tenants t ON t.id=tm.tenant_id WHERE t.branch_id=$1 AND kr.status IN('submitted','under_review')
      AND ($2::uuid IS NULL OR t.configuration_id=$2)`, [branchId, configurationId]),
    pool.query(`SELECT COUNT(*) FILTER(WHERE c.status IN('pending','received'))::int AS pending,
      COALESCE(SUM(c.amount_pence) FILTER(WHERE c.status IN('received','reconciled') AND date_trunc('month',c.created_at)=date_trunc('month',NOW())),0)::numeric / 100 AS this_month
      FROM contributions c JOIN tenants t ON t.id=c.tenant_id WHERE t.branch_id=$1 AND ($2::uuid IS NULL OR t.configuration_id=$2)`, [branchId, configurationId]),
    pool.query(`SELECT COUNT(*) FILTER(WHERE pi.status IN('pending','approved'))::int AS pending,
      COALESCE(SUM(pi.net_payout_pence) FILTER(WHERE pi.status='paid' AND date_trunc('month',p.paid_at)=date_trunc('month',NOW())),0)::numeric / 100 AS this_month
      FROM payout_intents pi JOIN tenants t ON t.id=pi.tenant_id LEFT JOIN payouts p ON p.payout_intent_id=pi.id
      WHERE t.branch_id=$1 AND ($2::uuid IS NULL OR t.configuration_id=$2)`, [branchId, configurationId]),
  ]);
  res.json({ ok: true, data: {
    tenants: tenants.rows[0],
    members: { total: members.rows[0].total, kycPending: kyc.rows[0].pending },
    contributions: { pendingConfirmation: contributions.rows[0].pending, thisMonthGbp: Number(contributions.rows[0].this_month || 0).toFixed(2) },
    payouts: { pendingFees: 0, pendingConfirmation: payouts.rows[0].pending, thisMonthGbp: Number(payouts.rows[0].this_month || 0).toFixed(2) },
  }});
}));

router.get('/branch-admin/tenants/summary', requireAuth, asyncRoute(async (req, res) => {
  const branchId = await branchForUser(req);
  const result = await pool.query(`SELECT t.id,t.configuration_id,t.tenant_sequence,t.capacity,t.status,
      c.name AS configuration_name,c.contribution_amount_pence,c.frequency,
      COUNT(tm.id) FILTER(WHERE tm.registration_status='registered')::int AS occupied_positions,
      COUNT(tm.id) FILTER(WHERE tm.registration_status='registered' AND tm.onboarding_status='approved' AND tm.verification_status='approved')::int AS verified_members
    FROM tenants t JOIN circle_configurations c ON c.id=t.configuration_id
    LEFT JOIN tenant_members tm ON tm.tenant_id=t.id
    WHERE t.branch_id=$1 GROUP BY t.id,c.id ORDER BY t.created_at DESC`, [branchId]);
  res.json({ ok: true, data: { tenants: result.rows.map(r => ({
    id:r.id, configurationId:r.configuration_id, configurationName:r.configuration_name,
    sequence:r.tenant_sequence, capacity:r.capacity, status:String(r.status).toUpperCase(),
    occupiedPositions:r.occupied_positions, verifiedMembers:r.verified_members,
    contributionAmountPence:r.contribution_amount_pence, frequency:String(r.frequency).toUpperCase(),
  }))}});
}));

router.get('/branch-admin/contributions/tenants/:tenantId/cycle', requireAuth, asyncRoute(async (req,res) => {
  const tenantId=z.string().uuid().parse(req.params.tenantId);
  const access=await pool.query(`SELECT t.branch_id FROM tenants t WHERE t.id=$1 AND (
    EXISTS(SELECT 1 FROM branch_admins ba WHERE ba.branch_id=t.branch_id AND ba.user_id=$2 AND ba.status='active')
    OR $3::boolean)`,[tenantId,req.auth!.userId,req.auth!.role==='SUPER_ADMIN']);
  if(!access.rowCount)throw new AppError({code:'TENANT_FORBIDDEN',httpStatus:403,message:'You cannot view this circle'});
  const result=await pool.query(`SELECT c.id,c.amount_pence::text AS amount_pence,c.status,c.payment_reference,
    c.received_at,c.reconciled_at,tm.position,cp.period_number
    FROM contributions c JOIN tenant_members tm ON tm.id=c.tenant_member_id
    JOIN contribution_periods cp ON cp.id=c.period_id WHERE c.tenant_id=$1 ORDER BY cp.period_number,tm.position`,[tenantId]);
  res.json({ok:true,data:{contributions:result.rows.map(r=>({...r,amountPence:r.amount_pence,position:r.position,status:String(r.status).toUpperCase()}))}});
}));

router.get('/branch-admin/contributions', requireAuth, asyncRoute(async(req,res)=>{
  const branchId=await branchForUser(req);
  const tenantId=req.query.tenantId?z.string().uuid().parse(req.query.tenantId):null;
  const result=await pool.query(`SELECT c.id,c.tenant_id,c.period_id,cp.period_number,c.tenant_member_id,u.full_name,u.phone_e164,
    tm.position,c.amount_pence::text AS amount_pence,c.status,c.payment_reference,c.received_at,c.reconciled_at,c.created_at
    FROM contributions c JOIN tenants t ON t.id=c.tenant_id JOIN contribution_periods cp ON cp.id=c.period_id
    JOIN tenant_members tm ON tm.id=c.tenant_member_id JOIN users u ON u.id=tm.user_id
    WHERE t.branch_id=$1 AND ($2::uuid IS NULL OR t.id=$2) ORDER BY c.created_at DESC LIMIT 500`,[branchId,tenantId]);
  res.json({ok:true,data:{contributions:result.rows.map(r=>({...r,amountPence:r.amount_pence,tenantId:r.tenant_id,periodNumber:r.period_number,memberName:r.full_name,state:String(r.status).toUpperCase()})),total:result.rowCount}});
}));

router.get('/branch-admin/payouts', requireAuth, asyncRoute(async(req,res)=>{
  const branchId=await branchForUser(req);
  const tenantId=req.query.tenantId?z.string().uuid().parse(req.query.tenantId):null;
  const result=await pool.query(`SELECT pi.id,pi.tenant_id,pi.collection_position,pi.gross_pool_pence,pi.tvc_adjustment_pence,
    pi.amount_after_tvc_pence,pi.platform_fee_bps,pi.platform_fee_pence,pi.net_payout_pence,pi.status,pi.approved_at,pi.created_at,
    tm.user_id AS recipient_user_id,u.full_name AS recipient_name,p.id AS payout_id,p.status AS payment_status,p.payment_reference,p.paid_at
    FROM payout_intents pi JOIN tenants t ON t.id=pi.tenant_id JOIN tenant_members tm ON tm.id=pi.recipient_member_id
    JOIN users u ON u.id=tm.user_id LEFT JOIN payouts p ON p.payout_intent_id=pi.id
    WHERE t.branch_id=$1 AND ($2::uuid IS NULL OR t.id=$2) ORDER BY pi.created_at DESC LIMIT 500`,[branchId,tenantId]);
  res.json({ok:true,data:{intents:result.rows.map(r=>({
    ...r,tenantId:r.tenant_id,recipientUserId:r.recipient_user_id,recipientName:r.recipient_name,
    grossPence:r.gross_pool_pence, tvcAdjustmentPence:r.tvc_adjustment_pence,potAfterTvcPence:r.amount_after_tvc_pence,
    platformFeePence:r.platform_fee_pence,netAmountGbp:(Number(r.net_payout_pence)/100).toFixed(2),
    state:String(r.status).toUpperCase(),reference:r.payment_reference,
  })),total:result.rowCount}});
}));


router.get('/branch-admin/circle-configurations', requireAuth, asyncRoute(async(req,res)=>{
  const branchId=await branchForUser(req);
  const result=await pool.query(`SELECT id,branch_id,name,contribution_amount_pence,frequency,max_co_savers,collection_positions,duration_periods,status,public_join_enabled,maintenance_fee_bps,created_at
    FROM circle_configurations WHERE branch_id=$1 ORDER BY created_at DESC`,[branchId]);
  res.json({ok:true,data:result.rows.map(r=>({...r,branchId:r.branch_id,contributionAmountPence:r.contribution_amount_pence,
    contributionFrequency:String(r.frequency).toUpperCase(),memberCapacity:r.max_co_savers,capacity:r.max_co_savers,
    durationPeriods:r.duration_periods,maintenanceFeeBps:r.maintenance_fee_bps,publicJoinEnabled:r.public_join_enabled}))});
}));

export { router as legacyDashboardRoutes };
