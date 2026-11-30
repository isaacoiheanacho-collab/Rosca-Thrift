import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { pool } from '../../db';
import { requireAuth } from '../auth/auth.middleware';

const router=Router();
const asyncRoute=(fn:(req:Request,res:Response)=>Promise<void>)=>(req:Request,res:Response,next:NextFunction)=>{void fn(req,res).catch(next);};
const pagination=(req:Request)=>({
 limit:z.coerce.number().int().min(1).max(100).default(50).parse(req.query.limit),
 offset:z.coerce.number().int().min(0).max(1000000).default(0).parse(req.query.offset)
});

router.get('/memberships',requireAuth,asyncRoute(async(req,res)=>{
 const {limit,offset}=pagination(req);
 const result=await pool.query(
  `SELECT t.id AS tenant_id,t.tenant_sequence,t.status AS tenant_status,t.activated_at,t.schedule_start_at,t.schedule_end_at,b.name AS branch_name,
          tm.id AS tenant_member_id,tm.position,tm.registration_status,tm.onboarding_status,tm.verification_status,tm.joined_at,
          c.id AS configuration_id,c.name AS configuration_name,c.contribution_amount_pence,c.frequency,c.max_co_savers,c.duration_periods,c.maintenance_fee_bps,
          rv.vote AS renewal_vote,t.renewal_deadline_at,t.renewed_to_tenant_id
   FROM tenant_members tm JOIN tenants t ON t.id=tm.tenant_id
   JOIN branches b ON b.id=t.branch_id JOIN circle_configurations c ON c.id=t.configuration_id
   LEFT JOIN tenant_renewal_votes rv ON rv.tenant_id=t.id AND rv.user_id=tm.user_id
   WHERE tm.user_id=$1 ORDER BY tm.joined_at DESC,t.created_at DESC LIMIT $2 OFFSET $3`,
  [req.auth!.userId,limit,offset]);
 res.json({ok:true,data:result.rows,pagination:{limit,offset}});
}));
router.get('/contributions',requireAuth,asyncRoute(async(req,res)=>{
 const {limit,offset}=pagination(req);
 const result=await pool.query(
  `SELECT c.id,c.tenant_id,c.period_id,cp.period_number,c.amount_pence,c.status,c.payment_provider,c.payment_reference,c.received_at,c.reconciled_at,c.created_at,
          t.tenant_sequence,cc.name AS tenant_name
   FROM contributions c JOIN tenant_members tm ON tm.id=c.tenant_member_id
   JOIN tenants t ON t.id=c.tenant_id JOIN circle_configurations cc ON cc.id=t.configuration_id
   JOIN contribution_periods cp ON cp.id=c.period_id
   WHERE tm.user_id=$1 ORDER BY c.created_at DESC,c.id DESC LIMIT $2 OFFSET $3`,
  [req.auth!.userId,limit,offset]);
 res.json({ok:true,data:result.rows.map(r=>({...r,tenantName:r.tenant_name,tenure:r.tenant_sequence,cycle:r.period_number,
  amountPence:r.amount_pence,status:String(r.status).toUpperCase(),reference:r.payment_reference||r.id,
  createdAt:r.created_at,confirmedAt:r.reconciled_at||r.received_at})),pagination:{limit,offset}});
}));
router.get('/ledger',requireAuth,asyncRoute(async(req,res)=>{
 const {limit,offset}=pagination(req);
 const result=await pool.query(
  `SELECT lt.id,lt.tenant_id,lt.transaction_type,lt.amount_pence,lt.currency,lt.reference_type,lt.reference_id,
          lt.external_reference,lt.status,lt.occurred_at,cc.name AS tenant_name,t.tenant_sequence,
          COALESCE(cp.period_number,pi.collection_position) AS cycle
   FROM ledger_transactions lt JOIN tenants t ON t.id=lt.tenant_id
   JOIN circle_configurations cc ON cc.id=t.configuration_id
   LEFT JOIN contributions lc ON lt.reference_type='contribution' AND lc.id=lt.reference_id
   LEFT JOIN contribution_periods cp ON cp.id=lc.period_id
   LEFT JOIN payout_intents pi ON lt.reference_type='payout_intent' AND pi.id=lt.reference_id
   WHERE
    (lt.reference_type='contribution' AND EXISTS(
      SELECT 1 FROM contributions c JOIN tenant_members tm ON tm.id=c.tenant_member_id
      WHERE c.id=lt.reference_id AND tm.user_id=$1))
    OR
    (lt.reference_type='payout_intent' AND EXISTS(
      SELECT 1 FROM payout_intents pi JOIN tenant_members tm ON tm.id=pi.recipient_member_id
      WHERE pi.id=lt.reference_id AND tm.user_id=$1))
   ORDER BY lt.occurred_at DESC,lt.id DESC LIMIT $2 OFFSET $3`,
  [req.auth!.userId,limit,offset]);
 res.json({ok:true,data:result.rows.map(r=>({...r,entryType:['contribution_received','payout_reversal','platform_fee_reversal'].includes(r.transaction_type)?'CREDIT':'DEBIT',
  amountPence:Math.abs(Number(r.amount_pence)),reference:r.external_reference||String(r.reference_type)+':'+String(r.reference_id),
  createdAt:r.occurred_at,tenantName:r.tenant_name,tenure:r.tenant_sequence,cycle:r.cycle})),pagination:{limit,offset}});
}));
router.get('/payouts',requireAuth,asyncRoute(async(req,res)=>{
 const {limit,offset}=pagination(req);
 const result=await pool.query(
  `SELECT pi.id,pi.tenant_id,pi.collection_position,pi.gross_pool_pence,pi.tvc_adjustment_pence,
          pi.amount_after_tvc_pence,pi.platform_fee_bps,pi.platform_fee_pence,pi.net_payout_pence,
          pi.status,pi.approved_at,pi.created_at,p.id AS payout_id,p.status AS payment_status,p.payment_provider,p.payment_reference,p.paid_at,
          t.tenant_sequence,cc.name AS tenant_name,cp.due_at
   FROM payout_intents pi JOIN tenant_members tm ON tm.id=pi.recipient_member_id
   JOIN tenants t ON t.id=pi.tenant_id JOIN circle_configurations cc ON cc.id=t.configuration_id
   LEFT JOIN contribution_periods cp ON cp.tenant_id=pi.tenant_id AND cp.period_number=pi.collection_position
   LEFT JOIN payouts p ON p.payout_intent_id=pi.id
   WHERE tm.user_id=$1 ORDER BY pi.created_at DESC,pi.id DESC LIMIT $2 OFFSET $3`,
  [req.auth!.userId,limit,offset]);
 res.json({ok:true,data:result.rows.map(r=>({...r,tenantName:r.tenant_name,tenure:r.tenant_sequence,cycle:r.collection_position,dueDate:r.due_at,
  grossPence:r.gross_pool_pence,tvcAdjustmentPence:r.tvc_adjustment_pence,potAfterTvcPence:r.amount_after_tvc_pence,
  platformFeeBps:r.platform_fee_bps,platformFeePence:r.platform_fee_pence,netAmountGbp:(Number(r.net_payout_pence)/100).toFixed(2),
  state:r.status==='paid'?'CONFIRMED':String(r.status).toUpperCase(),reference:r.payment_reference||r.id})),pagination:{limit,offset}});
}));
export {router as memberDataRoutes};
