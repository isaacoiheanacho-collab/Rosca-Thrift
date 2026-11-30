import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { pool } from '../../db';
import { AppError } from '../../errors/AppError';
import { requireAuth } from '../auth/auth.middleware';

const router=Router();
const asyncRoute=(fn:(req:Request,res:Response)=>Promise<void>)=>(req:Request,res:Response,next:NextFunction)=>{void fn(req,res).catch(next);};
function superOnly(req:Request){if(req.auth!.role!=='SUPER_ADMIN')throw new AppError({code:'SUPER_ADMIN_REQUIRED',httpStatus:403,message:'Only a Super Admin can access platform-wide data'});}
const paging=(req:Request)=>({limit:z.coerce.number().int().min(1).max(100).default(50).parse(req.query.limit),offset:z.coerce.number().int().min(0).max(1000000).default(0).parse(req.query.offset)});

router.get('/branches',requireAuth,asyncRoute(async(req,res)=>{
 superOnly(req); const {limit,offset}=paging(req);
 const result=await pool.query(
  `SELECT b.id,b.name,b.slug,b.status,b.contact_email,b.contact_phone,b.description,b.created_at,
          COALESCE((SELECT kr.status FROM kyc_records kr WHERE kr.branch_id=b.id AND kr.tenant_member_id IS NULL ORDER BY kr.created_at DESC LIMIT 1),'not_submitted') AS admin_kyc_status,
          (SELECT u.full_name FROM branch_admins ba JOIN users u ON u.id=ba.user_id
           WHERE ba.branch_id=b.id AND ba.status='active' ORDER BY ba.created_at LIMIT 1) AS admin_name,
          COUNT(DISTINCT cc.id)::int AS configuration_count,
          COUNT(DISTINCT t.id)::int AS tenant_count,
          COUNT(DISTINCT tm.id) FILTER(WHERE tm.registration_status='registered')::int AS registered_members
   FROM branches b LEFT JOIN circle_configurations cc ON cc.branch_id=b.id
   LEFT JOIN tenants t ON t.branch_id=b.id LEFT JOIN tenant_members tm ON tm.tenant_id=t.id
   GROUP BY b.id ORDER BY b.created_at DESC LIMIT $1 OFFSET $2`,[limit,offset]);
 res.json({ok:true,data:result.rows.map(r=>({...r,onboardingStatus:r.status==='active'?'APPROVED':r.status==='rejected'?'REJECTED':r.status==='pending'?'PENDING':String(r.status).toUpperCase(),
  contactEmail:r.contact_email,contactPhone:r.contact_phone,adminName:r.admin_name,adminKycStatus:['submitted','under_review'].includes(String(r.admin_kyc_status).toLowerCase())?'PENDING':String(r.admin_kyc_status).toUpperCase(),
  configurationCount:r.configuration_count,tenantCount:r.tenant_count,registeredMembers:r.registered_members})),pagination:{limit,offset}});
}));
router.get('/tenants',requireAuth,asyncRoute(async(req,res)=>{
 superOnly(req); const {limit,offset}=paging(req);
 const status=req.query.status?z.enum(['filling','awaiting_verification','active','completed','renewal_voting','ended','suspended','cancelled']).parse(req.query.status):null;
 const result=await pool.query(
  `SELECT t.id,t.branch_id,b.name AS branch_name,t.configuration_id,c.name AS configuration_name,
          t.tenant_sequence,t.capacity,t.status,t.activated_at,t.schedule_end_at,t.renewal_deadline_at,t.created_at,
          COALESCE((SELECT MAX(period_number) FILTER(WHERE status='open') FROM contribution_periods WHERE tenant_id=t.id),
            (SELECT MAX(period_number) FROM contribution_periods WHERE tenant_id=t.id),1) AS current_cycle,
          COUNT(tm.id) FILTER(WHERE tm.registration_status='registered')::int AS occupied_positions,
          u.full_name AS admin_name
   FROM tenants t JOIN branches b ON b.id=t.branch_id JOIN circle_configurations c ON c.id=t.configuration_id
   LEFT JOIN tenant_members tm ON tm.tenant_id=t.id
   LEFT JOIN LATERAL(SELECT ba.user_id FROM branch_admins ba WHERE ba.branch_id=b.id AND ba.status='active' ORDER BY ba.created_at LIMIT 1) ba ON TRUE
   LEFT JOIN users u ON u.id=ba.user_id
   WHERE ($1::text IS NULL OR t.status=$1)
   GROUP BY t.id,b.name,c.name,u.full_name ORDER BY t.created_at DESC LIMIT $2 OFFSET $3`,
  [status,limit,offset]);
 res.json({ok:true,data:result.rows.map(r=>({...r,name:r.configuration_name,branchName:r.branch_name,
  status:String(r.status).toUpperCase(),current_cycle:r.current_cycle,current_tenure:r.tenant_sequence,member_count:r.occupied_positions})),pagination:{limit,offset}});
}));
router.get('/analytics',requireAuth,asyncRoute(async(req,res)=>{
 superOnly(req);
 const [branches,tenants,members,contributions,payouts,fees]=await Promise.all([
  pool.query("SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE status='active')::int AS active FROM branches"),
  pool.query("SELECT status,COUNT(*)::int AS count FROM tenants GROUP BY status ORDER BY status"),
  pool.query("SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE registration_status='registered')::int AS registered FROM tenant_members"),
  pool.query("SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE status IN('received','reconciled'))::int AS received,COALESCE(SUM(amount_pence) FILTER(WHERE status IN('received','reconciled')),0)::text AS received_pence FROM contributions"),
  pool.query("SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE status='paid')::int AS paid,COALESCE(SUM(net_payout_pence) FILTER(WHERE status='paid'),0)::text AS net_paid_pence FROM payout_intents"),
  pool.query("SELECT COALESCE(SUM(platform_fee_pence) FILTER(WHERE status='paid'),0)::text AS collected_fee_pence FROM payout_intents")
 ]);
 res.json({ok:true,data:{branches:branches.rows[0],tenantsByStatus:tenants.rows,members:members.rows[0],contributions:contributions.rows[0],payouts:payouts.rows[0],platformFees:fees.rows[0]}});
}));
router.patch('/branches/:branchId/status',requireAuth,asyncRoute(async(req,res)=>{
 superOnly(req);
 const branchId=z.string().uuid().parse(req.params.branchId);
 const input=z.object({
  status:z.enum(['pending','active','inactive','suspended','rejected']),
  reason:z.string().trim().min(5).max(500)
 }).strict().parse(req.body);
 const data=await (async()=>{
  const current=await pool.query('SELECT status FROM branches WHERE id=$1',[branchId]);
  if(!current.rowCount)throw new AppError({code:'BRANCH_NOT_FOUND',httpStatus:404,message:'Branch not found'});
  const result=await pool.query('UPDATE branches SET status=$1 WHERE id=$2 RETURNING id,name,slug,status',[input.status,branchId]);
  await pool.query(
   `INSERT INTO lifecycle_events(branch_id,actor_user_id,entity_type,entity_id,event_type,old_state,new_state,metadata)
    VALUES($1,$2,'branch',$1,'branch_status_changed',$3,$4,$5::jsonb)`,
   [branchId,req.auth!.userId,current.rows[0].status,input.status,JSON.stringify({reason:input.reason})]
  );
  return result.rows[0];
 })();
 res.json({ok:true,data});
}));
export {router as superAdminRoutes};
