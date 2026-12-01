import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { pool } from '../../db';
import { AppError } from '../../errors/AppError';
import { getPresignedDownloadUrl } from '../../utils/s3';
import { requireAuth } from '../auth/auth.middleware';

const router=Router();
const asyncRoute=(fn:(req:Request,res:Response)=>Promise<void>)=>(req:Request,res:Response,next:NextFunction)=>{void fn(req,res).catch(next);};
const querySchema=z.object({branchId:z.string().uuid(),tenantId:z.string().uuid().optional(),status:z.string().max(40).optional(),limit:z.coerce.number().int().min(1).max(100).default(50),offset:z.coerce.number().int().min(0).max(1000000).default(0)});
async function assertBranch(branchId:string,userId:string,role:string){
 if(role==='SUPER_ADMIN')return;
 const access=await pool.query("SELECT 1 FROM branch_admins WHERE branch_id=$1 AND user_id=$2 AND status='active'",[branchId,userId]);
 if(!access.rowCount)throw new AppError({code:'BRANCH_FORBIDDEN',httpStatus:403,message:'You cannot view this branch'});
}
router.get('/tenants',requireAuth,asyncRoute(async(req,res)=>{
 const q=querySchema.parse(req.query); await assertBranch(q.branchId,req.auth!.userId,req.auth!.role);
 const result=await pool.query(
  `SELECT t.id,t.branch_id,t.configuration_id,t.tenant_sequence,t.capacity,t.status,t.activated_at,t.schedule_start_at,t.schedule_end_at,t.created_at,
          COALESCE((SELECT MAX(period_number) FILTER(WHERE status='open') FROM contribution_periods WHERE tenant_id=t.id),
            (SELECT MAX(period_number) FROM contribution_periods WHERE tenant_id=t.id),1) AS current_cycle,
          c.name AS configuration_name,c.contribution_amount_pence,c.frequency,c.duration_periods,c.maintenance_fee_bps,
          COUNT(tm.id) FILTER(WHERE tm.registration_status='registered')::int AS occupied_positions,
          COUNT(tm.id) FILTER(WHERE tm.registration_status='registered' AND tm.onboarding_status='approved' AND tm.verification_status='approved')::int AS verified_members
   FROM tenants t JOIN circle_configurations c ON c.id=t.configuration_id LEFT JOIN tenant_members tm ON tm.tenant_id=t.id
   WHERE t.branch_id=$1 AND ($2::text IS NULL OR t.status=$2)
   GROUP BY t.id,c.id ORDER BY t.created_at DESC LIMIT $3 OFFSET $4`,
  [q.branchId,q.status??null,q.limit,q.offset]);
 res.json({ok:true,data:result.rows,pagination:{limit:q.limit,offset:q.offset}});
}));
router.get('/tenants/:tenantId',requireAuth,asyncRoute(async(req,res)=>{
 const tenantId=z.string().uuid().parse(req.params.tenantId);
 const result=await pool.query(
  `SELECT t.id,t.branch_id,t.configuration_id,t.tenant_sequence,t.capacity,t.status,t.activated_at,t.schedule_start_at,t.schedule_end_at,
          c.name AS configuration_name,c.contribution_amount_pence,c.frequency,c.duration_periods,c.maintenance_fee_bps
   FROM tenants t JOIN circle_configurations c ON c.id=t.configuration_id WHERE t.id=$1`,[tenantId]);
 if(!result.rowCount)throw new AppError({code:'TENANT_NOT_FOUND',httpStatus:404,message:'Circle group not found'});
 await assertBranch(result.rows[0].branch_id,req.auth!.userId,req.auth!.role);
 const [members,schedule]=await Promise.all([
  pool.query(`SELECT tm.id,tm.user_id,u.full_name,u.phone_e164,tm.position,tm.registration_status,tm.onboarding_status,tm.verification_status,tm.joined_at
              FROM tenant_members tm JOIN users u ON u.id=tm.user_id WHERE tm.tenant_id=$1 ORDER BY tm.position`,[tenantId]),
  pool.query(`SELECT cp.id,cp.period_number,cp.due_at,cp.status,pi.id AS payout_intent_id,pi.status AS payout_status,
                     pi.net_payout_pence,pi.platform_fee_pence
              FROM contribution_periods cp LEFT JOIN payout_intents pi ON pi.tenant_id=cp.tenant_id AND pi.collection_position=cp.period_number
              WHERE cp.tenant_id=$1 ORDER BY cp.period_number`,[tenantId])
 ]);
 res.json({ok:true,data:{...result.rows[0],members:members.rows,schedule:schedule.rows}});
}));
router.get('/contributions',requireAuth,asyncRoute(async(req,res)=>{
 const q=querySchema.parse(req.query);await assertBranch(q.branchId,req.auth!.userId,req.auth!.role);
 const result=await pool.query(
  `SELECT co.id,co.tenant_id,co.period_id,cp.period_number,co.tenant_member_id,u.full_name,u.phone_e164,
          tm.position,cc.name AS configuration_name,co.amount_pence,co.status,co.payment_reference,co.received_at,co.reconciled_at,co.created_at,
          rr.id AS receipt_id,rr.storage_key AS receipt_storage_key,rr.created_at AS receipt_created_at
   FROM contributions co JOIN tenants t ON t.id=co.tenant_id JOIN circle_configurations cc ON cc.id=t.configuration_id
   JOIN contribution_periods cp ON cp.id=co.period_id
   JOIN tenant_members tm ON tm.id=co.tenant_member_id JOIN users u ON u.id=tm.user_id
   LEFT JOIN LATERAL(SELECT id,storage_key,created_at FROM receipts WHERE contribution_id=co.id ORDER BY created_at DESC LIMIT 1) rr ON TRUE
   WHERE t.branch_id=$1 AND ($2::uuid IS NULL OR co.tenant_id=$2) AND ($3::text IS NULL OR co.status=$3)
   ORDER BY co.created_at DESC,co.id DESC LIMIT $4 OFFSET $5`,
  [q.branchId,q.tenantId??null,q.status??null,q.limit,q.offset]);
 const rows=await Promise.all(result.rows.map(async r=>{
  const objectUrl=r.receipt_storage_key?await getPresignedDownloadUrl(r.receipt_storage_key,300):null;
  const base={id:r.id,tenantId:r.tenant_id,tenantName:r.configuration_name,userName:r.full_name,
   reference:r.payment_reference||('THRIFT-'+String(r.id).slice(0,8)),cycle:r.period_number,
   amountPence:r.amount_pence,expectedAmountPence:r.amount_pence,
   receipt:r.receipt_id?{id:r.receipt_id,claimedAmountPence:r.amount_pence,objectUrl}:null,
   objectUrl,uploadedAt:r.receipt_created_at||r.created_at,confirmedAt:r.reconciled_at||r.received_at};
  return {...base,status:String(r.status).toUpperCase(),rejectionReason:r.status==='failed'?'Receipt rejected by Branch Admin':null};
 }));
 res.json({ok:true,data:rows,pagination:{limit:q.limit,offset:q.offset}});
}));
router.get('/payouts',requireAuth,asyncRoute(async(req,res)=>{
 const q=querySchema.parse(req.query);await assertBranch(q.branchId,req.auth!.userId,req.auth!.role);
 const result=await pool.query(
  `SELECT pi.id,pi.tenant_id,pi.collection_position,tm.user_id,tm.position,u.full_name,u.phone_e164,
          t.tenant_sequence,t.capacity,cc.name AS configuration_name,cp.due_at,
          pi.gross_pool_pence,pi.tvc_adjustment_pence,pi.amount_after_tvc_pence,pi.platform_fee_bps,
          pi.platform_fee_pence,pi.net_payout_pence,pi.status,pi.approved_at,pi.created_at,
          fp.status AS fee_payment_status,fp.transfer_reference AS fee_transfer_reference,fp.rejection_reason AS fee_rejection_reason,fp.created_at AS fee_submitted_at,
          p.id AS payout_id,p.status AS payment_status,p.payment_provider,p.payment_reference,p.paid_at,p.failure_reason,
          rr.id AS receipt_id,rr.storage_key AS receipt_storage_key
   FROM payout_intents pi JOIN tenants t ON t.id=pi.tenant_id JOIN circle_configurations cc ON cc.id=t.configuration_id
   JOIN contribution_periods cp ON cp.tenant_id=pi.tenant_id AND cp.period_number=pi.collection_position
   JOIN tenant_members tm ON tm.id=pi.recipient_member_id JOIN users u ON u.id=tm.user_id
   LEFT JOIN payouts p ON p.payout_intent_id=pi.id
   LEFT JOIN platform_maintenance_fee_payments fp ON fp.payout_intent_id=pi.id
   LEFT JOIN LATERAL(SELECT id,storage_key FROM receipts WHERE payout_id=p.id ORDER BY created_at DESC LIMIT 1) rr ON TRUE
   WHERE t.branch_id=$1 AND ($2::uuid IS NULL OR pi.tenant_id=$2) AND ($3::text IS NULL OR pi.status=$3)
   ORDER BY pi.created_at DESC,pi.id DESC LIMIT $4 OFFSET $5`,
  [q.branchId,q.tenantId??null,q.status??null,q.limit,q.offset]);
 const rows=await Promise.all(result.rows.map(async r=>({
  id:r.id,tenantId:r.tenant_id,tenantName:r.configuration_name,cycle:r.collection_position,tenure:r.tenant_sequence,
  recipientUserId:r.user_id,recipientName:r.full_name,recipientSlot:r.position,dueDate:r.due_at,createdAt:r.created_at,
  grossPence:r.gross_pool_pence,tvcAdjustmentPence:r.tvc_adjustment_pence,potAfterTvcPence:r.amount_after_tvc_pence,
  platformFeeBps:r.platform_fee_bps,platformFeePence:r.platform_fee_pence,
  feePaymentStatus:r.fee_payment_status?String(r.fee_payment_status).toUpperCase():'NOT_SUBMITTED',
  feeTransferReference:r.fee_transfer_reference||null,feeRejectionReason:r.fee_rejection_reason||null,feeSubmittedAt:r.fee_submitted_at||null,netAmountGbp:(Number(r.net_payout_pence)/100).toFixed(2),
  state:r.status==='paid'?'CONFIRMED':r.status==='approved'&&r.receipt_id?'RECEIPT_UPLOADED':String(r.status).toUpperCase(),
  hasReceipt:Boolean(r.receipt_id),reference:r.payment_reference||r.id,payoutReceiptUrl:r.receipt_storage_key?await getPresignedDownloadUrl(r.receipt_storage_key,300):null,
  confirmedAt:r.paid_at,failureReason:r.failure_reason
 })));
 res.json({ok:true,data:rows,pagination:{limit:q.limit,offset:q.offset}});
}));
export {router as branchOperationsRoutes};
