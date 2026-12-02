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
          COALESCE(cp.period_number,pi.collection_position) AS cycle,
          CASE WHEN lt.reference_type='contribution' THEN contributor.full_name
               WHEN lt.reference_type='payout_intent' THEN recipient.full_name ELSE NULL END AS member_name,
          member_contribution.payment_reference AS payment_reference,
          member_contribution.bank_transaction_reference AS bank_transaction_reference
   FROM ledger_transactions lt JOIN tenants t ON t.id=lt.tenant_id
   JOIN circle_configurations cc ON cc.id=t.configuration_id
   LEFT JOIN contributions lc ON lt.reference_type='contribution' AND lc.id=lt.reference_id
   LEFT JOIN contribution_periods cp ON cp.id=lc.period_id
   LEFT JOIN payout_intents pi ON lt.reference_type='payout_intent' AND pi.id=lt.reference_id
   LEFT JOIN contributions member_contribution ON lt.reference_type='contribution' AND member_contribution.id=lt.reference_id
   LEFT JOIN tenant_members contributor_member ON contributor_member.id=member_contribution.tenant_member_id
   LEFT JOIN users contributor ON contributor.id=contributor_member.user_id
   LEFT JOIN tenant_members recipient_member ON recipient_member.id=pi.recipient_member_id
   LEFT JOIN users recipient ON recipient.id=recipient_member.user_id
   WHERE EXISTS(
    SELECT 1 FROM tenant_members access_tm
    WHERE access_tm.tenant_id=lt.tenant_id
      AND access_tm.user_id=$1 AND access_tm.registration_status='registered'
   )
   ORDER BY lt.occurred_at DESC,lt.id DESC LIMIT $2 OFFSET $3`,
  [req.auth!.userId,limit,offset]);
 res.json({ok:true,data:result.rows.map(r=>({...r,entryType:['contribution_received','payout_reversal','platform_fee_reversal'].includes(r.transaction_type)?'CREDIT':'DEBIT',
  amountPence:Math.abs(Number(r.amount_pence)),reference:r.external_reference||r.payment_reference||r.bank_transaction_reference||String(r.reference_type)+':'+String(r.reference_id),
  paymentReference:r.payment_reference||null,bankTransactionReference:r.bank_transaction_reference||null,
  transactionType:r.transaction_type,memberName:r.member_name||null,createdAt:r.occurred_at,tenantName:r.tenant_name,tenure:r.tenant_sequence,cycle:r.cycle})),pagination:{limit,offset}});
}));
router.get('/payouts',requireAuth,asyncRoute(async(req,res)=>{
 const {limit,offset}=pagination(req);
 const result=await pool.query(
  `SELECT pi.id,pi.tenant_id,pi.collection_position,pi.gross_pool_pence,pi.tvc_adjustment_pence,
          pi.amount_after_tvc_pence,pi.platform_fee_bps,pi.platform_fee_pence,pi.net_payout_pence,
          pi.status,pi.approved_at,pi.created_at,p.id AS payout_id,p.status AS payment_status,p.payment_provider,p.payment_reference,p.paid_at,
          t.tenant_sequence,cc.name AS tenant_name,cp.due_at,u.full_name AS recipient_name
   FROM payout_intents pi JOIN tenant_members tm ON tm.id=pi.recipient_member_id
   JOIN users u ON u.id=tm.user_id
   JOIN tenants t ON t.id=pi.tenant_id JOIN circle_configurations cc ON cc.id=t.configuration_id
   LEFT JOIN contribution_periods cp ON cp.tenant_id=pi.tenant_id AND cp.period_number=pi.collection_position
   LEFT JOIN payouts p ON p.payout_intent_id=pi.id
   WHERE EXISTS(SELECT 1 FROM tenant_members access_tm
     WHERE access_tm.tenant_id=pi.tenant_id AND access_tm.user_id=$1 AND access_tm.registration_status='registered')
   ORDER BY pi.created_at DESC,pi.id DESC LIMIT $2 OFFSET $3`,
  [req.auth!.userId,limit,offset]);
 res.json({ok:true,data:result.rows.map(r=>({...r,tenantName:r.tenant_name,tenure:r.tenant_sequence,cycle:r.collection_position,dueDate:r.due_at,
  grossPence:r.gross_pool_pence,tvcAdjustmentPence:r.tvc_adjustment_pence,potAfterTvcPence:r.amount_after_tvc_pence,
  platformFeeBps:r.platform_fee_bps,platformFeePence:r.platform_fee_pence,netAmountGbp:(Number(r.net_payout_pence)/100).toFixed(2),
  recipientName:r.recipient_name,state:r.status==='paid'?'CONFIRMED':String(r.status).toUpperCase(),reference:r.payment_reference||r.id})),pagination:{limit,offset}});
}));
router.get('/circle-overview',requireAuth,asyncRoute(async(req,res)=>{
 const tenantId=req.query.tenantId?z.string().uuid().parse(req.query.tenantId):null;
 const access=await pool.query(`SELECT t.id,t.tenant_sequence,t.status AS tenant_status,t.capacity,t.configuration_id,
   cc.name AS configuration_name,cc.contribution_amount_pence,cc.frequency,cc.duration_periods,cc.maintenance_fee_bps
   FROM tenants t JOIN circle_configurations cc ON cc.id=t.configuration_id
   JOIN tenant_members access_tm ON access_tm.tenant_id=t.id
   WHERE access_tm.user_id=$1 AND access_tm.registration_status='registered'
    AND ($2::uuid IS NULL OR t.id=$2)
   ORDER BY t.created_at DESC LIMIT 1`,[req.auth!.userId,tenantId]);
 if(!access.rowCount){res.status(403).json({ok:false,error:{code:'TENANT_MEMBERSHIP_REQUIRED',message:'You are not an active member of this circle'}});return;}
 const tenant=access.rows[0];
 const period=await pool.query(`SELECT id,period_number,status,due_at
   FROM contribution_periods WHERE tenant_id=$1
   ORDER BY CASE WHEN status='open' THEN 0
     WHEN status='completed' AND NOT EXISTS(SELECT 1 FROM payout_intents pi WHERE pi.tenant_id=contribution_periods.tenant_id AND pi.collection_position=contribution_periods.period_number AND pi.status='paid') THEN 1
     WHEN status='scheduled' THEN 2 ELSE 3 END,
    CASE WHEN status='scheduled' THEN period_number END ASC,period_number DESC
   LIMIT 1`,[tenant.id]);
 const current=period.rows[0]||null;
 const members=await pool.query(`SELECT tm.id AS tenant_member_id,tm.position,u.full_name,
   c.id AS contribution_id,c.amount_pence,c.status AS contribution_status,c.payment_reference,
   c.bank_transaction_reference,c.created_at AS contribution_created_at,c.received_at,c.reconciled_at,
   CASE WHEN c.id IS NULL THEN 'OUTSTANDING'
        WHEN c.status IN('received','reconciled') THEN 'PAID'
        WHEN c.status='failed' THEN 'FAILED' ELSE 'PENDING' END AS payment_state
   FROM tenant_members tm JOIN users u ON u.id=tm.user_id
   LEFT JOIN contributions c ON c.tenant_member_id=tm.id AND c.period_id=$2
   WHERE tm.tenant_id=$1 AND tm.registration_status='registered'
   ORDER BY tm.position`,[tenant.id,current?.id||null]);
 const payouts=await pool.query(`SELECT pi.id,pi.collection_position,pi.gross_pool_pence,pi.tvc_adjustment_pence,
   pi.amount_after_tvc_pence,pi.platform_fee_bps,pi.platform_fee_pence,pi.net_payout_pence,
   pi.status,pi.created_at,pi.approved_at,tm.position AS recipient_position,u.full_name AS recipient_name,
   p.status AS payment_status,p.payment_reference,p.paid_at
   FROM payout_intents pi JOIN tenant_members tm ON tm.id=pi.recipient_member_id
   JOIN users u ON u.id=tm.user_id LEFT JOIN payouts p ON p.payout_intent_id=pi.id
   WHERE pi.tenant_id=$1 ORDER BY pi.collection_position`,[tenant.id]);
 res.json({ok:true,data:{tenant:{id:tenant.id,tenantSequence:tenant.tenant_sequence,status:tenant.tenant_status,
   configurationId:tenant.configuration_id,configurationName:tenant.configuration_name,capacity:tenant.capacity,
   contributionAmountPence:tenant.contribution_amount_pence,frequency:tenant.frequency,durationPeriods:tenant.duration_periods,
   maintenanceFeeBps:tenant.maintenance_fee_bps},
   currentPeriod:current,members:members.rows.map(r=>({...r,fullName:r.full_name,position:r.position,
    amountPence:r.amount_pence,status:r.payment_state,reference:r.payment_reference||null,
    createdAt:r.contribution_created_at,confirmedAt:r.reconciled_at||r.received_at})),
   payouts:payouts.rows.map(r=>({...r,recipientName:r.recipient_name,recipientPosition:r.recipient_position,
    grossPence:r.gross_pool_pence,tvcAdjustmentPence:r.tvc_adjustment_pence,
    amountAfterTvcPence:r.amount_after_tvc_pence,platformFeeBps:r.platform_fee_bps,
    platformFeePence:r.platform_fee_pence,netPayoutPence:r.net_payout_pence,
    state:String(r.status).toUpperCase(),paymentStatus:r.payment_status,
    reference:r.payment_reference||r.id,paidAt:r.paid_at}))}});
}));
export {router as memberDataRoutes};
