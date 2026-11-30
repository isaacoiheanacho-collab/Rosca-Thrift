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
  `SELECT b.id,b.name,b.slug,b.status,b.created_at,
          COUNT(DISTINCT cc.id)::int AS configuration_count,
          COUNT(DISTINCT t.id)::int AS tenant_count,
          COUNT(DISTINCT tm.id) FILTER(WHERE tm.registration_status='registered')::int AS registered_members
   FROM branches b LEFT JOIN circle_configurations cc ON cc.branch_id=b.id
   LEFT JOIN tenants t ON t.branch_id=b.id LEFT JOIN tenant_members tm ON tm.tenant_id=t.id
   GROUP BY b.id ORDER BY b.created_at DESC LIMIT $1 OFFSET $2`,[limit,offset]);
 res.json({ok:true,data:result.rows,pagination:{limit,offset}});
}));
router.get('/tenants',requireAuth,asyncRoute(async(req,res)=>{
 superOnly(req); const {limit,offset}=paging(req);
 const status=req.query.status?z.enum(['filling','awaiting_verification','active','completed','renewal_voting','ended','suspended','cancelled']).parse(req.query.status):null;
 const result=await pool.query(
  `SELECT t.id,t.branch_id,b.name AS branch_name,t.configuration_id,c.name AS configuration_name,
          t.tenant_sequence,t.capacity,t.status,t.activated_at,t.schedule_end_at,t.renewal_deadline_at,
          COUNT(tm.id) FILTER(WHERE tm.registration_status='registered')::int AS occupied_positions
   FROM tenants t JOIN branches b ON b.id=t.branch_id JOIN circle_configurations c ON c.id=t.configuration_id
   LEFT JOIN tenant_members tm ON tm.tenant_id=t.id
   WHERE ($1::text IS NULL OR t.status=$1)
   GROUP BY t.id,b.name,c.name ORDER BY t.created_at DESC LIMIT $2 OFFSET $3`,
  [status,limit,offset]);
 res.json({ok:true,data:result.rows,pagination:{limit,offset}});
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
export {router as superAdminRoutes};
