import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import multer from 'multer';
import { randomUUID } from 'node:crypto';
import { pool } from '../../db';
import { AppError } from '../../errors/AppError';
import { requireAuth } from '../auth/auth.middleware';
import { uploadObject, getPresignedDownloadUrl, deleteObject } from '../../utils/s3';
import { sendSms } from '../../utils/sms';
import { decryptSensitiveField, encryptSensitiveField } from '../../utils/secure-fields';
import { calculatePayout } from '../payouts/payout-calculator';

const router = Router();


const asyncRoute = (fn: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) => { void fn(req, res).catch(next); };

router.get('/pwa-manifest', asyncRoute(async (req, res) => {
 const slug=z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).parse(req.query.branch);
 const result=await pool.query("SELECT name,slug FROM branches WHERE slug=$1 AND status='active' LIMIT 1",[slug]);
 if(!result.rowCount)throw new AppError({code:'BRANCH_NOT_FOUND',httpStatus:404,message:'This community is not available'});
 const name=String(result.rows[0].name);
 res.setHeader('Content-Type','application/manifest+json; charset=utf-8');
 res.setHeader('Cache-Control','public, max-age=300');
 res.json({
  id:`/join/index.html?branch=${encodeURIComponent(slug)}`,
  name:`${name} — ROSCA Thrift & Savings`,
  short_name:name.slice(0,24),
  description:`Join the savings community at ${name}`,
  start_url:`/join/index.html?branch=${encodeURIComponent(slug)}`,
  scope:'/',
  display:'standalone',
  background_color:'#0b0e11',
  theme_color:'#073F32',
  icons:[
   {src:'/icons/icon-192.png',sizes:'192x192',type:'image/png'},
   {src:'/icons/icon-512.png',sizes:'512x512',type:'image/png'}
  ]
 });
}));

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
  const [tenants, members, kyc, contributions, payouts, contributionsByTenant] = await Promise.all([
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
      (SELECT COUNT(*)::int FROM platform_maintenance_fee_payments f JOIN payout_intents fp ON fp.id=f.payout_intent_id
        JOIN tenants ft ON ft.id=fp.tenant_id WHERE ft.branch_id=$1 AND ($2::uuid IS NULL OR ft.configuration_id=$2) AND f.status='pending') AS pending_fees,
      COALESCE(SUM(pi.net_payout_pence) FILTER(WHERE pi.status='paid' AND date_trunc('month',p.paid_at)=date_trunc('month',NOW())),0)::numeric / 100 AS this_month
      FROM payout_intents pi JOIN tenants t ON t.id=pi.tenant_id LEFT JOIN payouts p ON p.payout_intent_id=pi.id
      WHERE t.branch_id=$1 AND ($2::uuid IS NULL OR t.configuration_id=$2)`, [branchId, configurationId]),
    pool.query(`SELECT c.tenant_id,cc.name AS tenant_name,COUNT(*)::int AS count,
      COALESCE(SUM(c.amount_pence),0)::text AS total_pence
      FROM contributions c JOIN tenants t ON t.id=c.tenant_id
      JOIN circle_configurations cc ON cc.id=t.configuration_id
      WHERE t.branch_id=$1 AND ($2::uuid IS NULL OR t.configuration_id=$2)
        AND c.status IN('received','reconciled')
      GROUP BY c.tenant_id,cc.name,t.tenant_sequence ORDER BY cc.name,t.tenant_sequence`,[branchId,configurationId]),
  ]);
  res.json({ ok: true, data: {
    tenants: tenants.rows[0],
    members: { total: members.rows[0].total, kycPending: kyc.rows[0].pending },
    contributions: { pendingConfirmation: contributions.rows[0].pending, thisMonthGbp: Number(contributions.rows[0].this_month || 0).toFixed(2) },
    payouts: { pendingFees: payouts.rows[0].pending_fees, pendingConfirmation: payouts.rows[0].pending, thisMonthGbp: Number(payouts.rows[0].this_month || 0).toFixed(2) },
    contributionsByTenant: contributionsByTenant.rows.map(r=>({tenantId:r.tenant_id,tenantName:r.tenant_name,count:r.count,totalPence:r.total_pence})),
  }});
}));

router.post('/branch-admin/tenants/:tenantId/activate', requireAuth, asyncRoute(async (req,res) => {
  if(req.auth!.role!=='BRANCH_ADMIN')throw new AppError({code:'BRANCH_ADMIN_REQUIRED',httpStatus:403,message:'Only the Branch Admin can activate a circle'});
  const tenantId=z.string().uuid().parse(req.params.tenantId);
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const tenantResult=await client.query(`SELECT id,branch_id,capacity,configuration_id,status FROM tenants WHERE id=$1::uuid FOR UPDATE`,[tenantId]);
    const tenant=tenantResult.rows[0];
    if(!tenant)throw new AppError({code:'TENANT_NOT_FOUND',httpStatus:404,message:'Circle not found'});
    const admin=await client.query("SELECT 1 FROM branch_admins WHERE branch_id=$1::uuid AND user_id=$2::uuid AND status='active'",[tenant.branch_id,req.auth!.userId]);
    if(!admin.rowCount)throw new AppError({code:'BRANCH_FORBIDDEN',httpStatus:403,message:'You cannot activate a circle in this branch'});
    if(tenant.status==='active'){
      const periods=await client.query("SELECT COUNT(*)::int AS count FROM contribution_periods WHERE tenant_id=$1::uuid",[tenantId]);
      await client.query('COMMIT');
      res.json({ok:true,data:{tenantId,status:'ACTIVE',activated:false,periodsCreated:periods.rows[0].count,alreadyActive:true}});
      return;
    }
    if(tenant.status!=='awaiting_verification')throw new AppError({code:'TENANT_NOT_READY',httpStatus:409,message:'Only a full circle awaiting verification can be activated'});
    const counts=await client.query(`SELECT COUNT(*) FILTER(WHERE tm.registration_status='registered')::int AS occupied,
      COUNT(*) FILTER(WHERE tm.registration_status='registered' AND tm.onboarding_status='approved'
       AND tm.verification_status='approved' AND u.phone_verified_at IS NOT NULL)::int AS eligible
      FROM tenant_members tm JOIN users u ON u.id=tm.user_id WHERE tm.tenant_id=$1::uuid`,[tenantId]);
    if(Number(counts.rows[0].occupied)!==Number(tenant.capacity))throw new AppError({code:'CIRCLE_NOT_FULL',httpStatus:409,message:'The circle must reach its configured capacity before activation'});
    if(Number(counts.rows[0].eligible)!==Number(tenant.capacity))throw new AppError({code:'MEMBER_VERIFICATION_INCOMPLETE',httpStatus:409,message:'Every saver must have approved KYC and a verified phone number before activation'});
    const config=await client.query("SELECT frequency,duration_periods FROM circle_configurations WHERE id=$1::uuid",[tenant.configuration_id]);
    if(!config.rowCount)throw new AppError({code:'CONFIGURATION_NOT_FOUND',httpStatus:500,message:'Circle configuration could not be loaded'});
    const frequency=config.rows[0].frequency,duration=Number(config.rows[0].duration_periods);
    await client.query(`UPDATE tenants SET status='active',activated_at=NOW(),schedule_start_at=NOW(),
      schedule_end_at=NOW()+CASE WHEN $2='weekly' THEN make_interval(weeks=>$3) ELSE make_interval(months=>$3) END
      WHERE id=$1::uuid AND status='awaiting_verification'`,[tenantId,frequency,duration]);
    await client.query(`INSERT INTO contribution_periods(tenant_id,period_number,period_start_at,due_at,period_end_at)
      SELECT $1::uuid,n,
       activation_time+CASE WHEN $2='weekly' THEN make_interval(weeks=>n-1) ELSE make_interval(months=>n-1) END,
       activation_time+CASE WHEN $2='weekly' THEN make_interval(weeks=>n) ELSE make_interval(months=>n) END,
       activation_time+CASE WHEN $2='weekly' THEN make_interval(weeks=>n) ELSE make_interval(months=>n) END
      FROM generate_series(1,$3::integer) AS periods(n)
      CROSS JOIN (SELECT activated_at AS activation_time FROM tenants WHERE id=$1::uuid) activation
      ON CONFLICT(tenant_id,period_number) DO NOTHING`,[tenantId,frequency,duration]);
    await client.query("UPDATE contribution_periods SET status='open' WHERE tenant_id=$1::uuid AND period_number=1 AND status='scheduled'",[tenantId]);
    await client.query(`INSERT INTO lifecycle_events(branch_id,tenant_id,actor_user_id,entity_type,entity_id,event_type,previous_state,new_state,metadata)
      VALUES($1::uuid,$2::uuid,$3::uuid,'tenant',$2::uuid,'tenant_activated','awaiting_verification','active',$4::jsonb)`,
      [tenant.branch_id,tenantId,req.auth!.userId,JSON.stringify({capacity:tenant.capacity,durationPeriods:duration,frequency,trigger:'branch_admin_activation_reconciliation'})]);
    await client.query(`INSERT INTO notifications(user_id,tenant_id,channel,notification_type,payload,status,sent_at)
      SELECT user_id,$1::uuid,'in_app','tenant.activated',$2::jsonb,'sent',NOW()
      FROM tenant_members WHERE tenant_id=$1::uuid AND registration_status='registered'`,
      [tenantId,JSON.stringify({capacity:tenant.capacity,durationPeriods:duration,frequency})]);
    await client.query('COMMIT');
    res.json({ok:true,data:{tenantId,status:'ACTIVE',activated:true,periodsCreated:duration,frequency}});
  }catch(error){await client.query('ROLLBACK');throw error;}
  finally{client.release();}
}));

router.get('/branch-admin/tenants/summary', requireAuth, asyncRoute(async (req, res) => {
  const branchId = await branchForUser(req);
  const result = await pool.query(`SELECT t.id,t.configuration_id,t.tenant_sequence,t.capacity,t.status,t.created_at,
      c.name AS configuration_name,c.contribution_amount_pence,c.frequency,
      COUNT(tm.id) FILTER(WHERE tm.registration_status='registered')::int AS occupied_positions,
      COUNT(tm.id) FILTER(WHERE tm.registration_status='registered' AND tm.onboarding_status='approved' AND tm.verification_status='approved' AND u.phone_verified_at IS NOT NULL)::int AS verified_members,
      COUNT(tm.id) FILTER(WHERE tm.registration_status='registered' AND tm.onboarding_status='approved' AND tm.verification_status='approved')::int AS kyc_approved_members,
      COUNT(tm.id) FILTER(WHERE tm.registration_status='registered' AND u.phone_verified_at IS NOT NULL)::int AS phone_verified_members,
      COALESCE(
    (SELECT MIN(cp.period_number) FROM contribution_periods cp WHERE cp.tenant_id=t.id AND cp.status IN('open','completed')
      AND NOT EXISTS(SELECT 1 FROM payout_intents pi WHERE pi.tenant_id=t.id AND pi.collection_position=cp.period_number AND pi.status='paid')),
    (SELECT MIN(cp.period_number) FROM contribution_periods cp WHERE cp.tenant_id=t.id AND cp.status='scheduled'),
    (SELECT MAX(cp.period_number) FROM contribution_periods cp WHERE cp.tenant_id=t.id),1) AS current_cycle
    FROM tenants t JOIN circle_configurations c ON c.id=t.configuration_id
    LEFT JOIN tenant_members tm ON tm.tenant_id=t.id
    LEFT JOIN users u ON u.id=tm.user_id
    WHERE t.branch_id=$1 GROUP BY t.id,c.id ORDER BY t.created_at DESC`, [branchId]);
  res.json({ ok: true, data: { tenants: result.rows.map(r => ({
    id:r.id, configurationId:r.configuration_id, configurationName:r.configuration_name,name:r.configuration_name,
    sequence:r.tenant_sequence,currentTenure:r.tenant_sequence,capacity:r.capacity,memberCapacity:r.capacity,
    memberCount:r.occupied_positions,currentCycle:r.current_cycle||1,createdAt:r.created_at,status:String(r.status).toUpperCase(),
    occupiedPositions:r.occupied_positions,verifiedMembers:r.verified_members,kycApprovedMembers:r.kyc_approved_members,phoneVerifiedMembers:r.phone_verified_members,
    contributionAmountPence:r.contribution_amount_pence,frequency:String(r.frequency).toUpperCase(),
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
    tm.position,t.tenant_sequence,b.reference_code AS branch_reference_code,cc.reference_code AS configuration_reference_code,
    cc.name AS configuration_name,c.amount_pence::text AS amount_pence,c.status,c.payment_reference,c.bank_transaction_reference,c.received_at,c.reconciled_at,c.created_at,
    rr.id AS receipt_id,rr.storage_key AS receipt_storage_key,rr.created_at AS receipt_created_at
    FROM contributions c JOIN tenants t ON t.id=c.tenant_id JOIN branches b ON b.id=t.branch_id JOIN circle_configurations cc ON cc.id=t.configuration_id
    JOIN contribution_periods cp ON cp.id=c.period_id JOIN tenant_members tm ON tm.id=c.tenant_member_id
    JOIN users u ON u.id=tm.user_id
    LEFT JOIN LATERAL(SELECT id,storage_key,created_at FROM receipts WHERE contribution_id=c.id ORDER BY created_at DESC LIMIT 1) rr ON TRUE
    WHERE t.branch_id=$1 AND ($2::uuid IS NULL OR t.id=$2) ORDER BY c.created_at DESC LIMIT 500`,[branchId,tenantId]);
  const rows=await Promise.all(result.rows.map(async r=>{
    const objectUrl=r.receipt_storage_key?await getPresignedDownloadUrl(r.receipt_storage_key,300):null;
    const base={id:r.id,tenantId:r.tenant_id,tenantName:r.configuration_name,userName:r.full_name,
      reference:r.payment_reference||('THRIFT-'+r.branch_reference_code+'-'+r.configuration_reference_code+'-T'+String(r.tenant_sequence).padStart(3,'0')+'-P'+String(r.period_number).padStart(2,'0')+'-M'+String(r.position).padStart(2,'0')),
      bankTransactionReference:r.bank_transaction_reference||null,cycle:r.period_number,
      amountPence:r.amount_pence,expectedAmountPence:r.amount_pence,
      receipt:r.receipt_id?{id:r.receipt_id,claimedAmountPence:r.amount_pence,objectUrl}:null,
      objectUrl,uploadedAt:r.receipt_created_at||r.created_at,confirmedAt:r.reconciled_at||r.received_at};
    return {...base,status:String(r.status).toUpperCase(),rejectionReason:r.status==='failed'?'Receipt rejected by Branch Admin':null};
  }));
  res.json({ok:true,data:{contributions:rows.filter(r=>['RECEIVED','RECONCILED'].includes(r.status)),
    intents:rows.filter(r=>r.status==='PENDING'),receipts:rows.filter(r=>r.status==='FAILED'),total:rows.length}});
}));

router.get('/branch-admin/payouts', requireAuth, asyncRoute(async(req,res)=>{
  const branchId=await branchForUser(req);
  const tenantId=req.query.tenantId?z.string().uuid().parse(req.query.tenantId):null;
  const result=await pool.query(`SELECT pi.id,pi.tenant_id,pi.collection_position,pi.gross_pool_pence,pi.tvc_adjustment_pence,
    pi.amount_after_tvc_pence,pi.platform_fee_bps,pi.platform_fee_pence,pi.net_payout_pence,pi.status,pi.approved_at,pi.created_at,
    t.tenant_sequence,c.name AS configuration_name,cp.due_at,tm.user_id AS recipient_user_id,u.full_name AS recipient_name,
    p.id AS payout_id,p.status AS payment_status,p.payment_reference,p.paid_at,rr.id AS receipt_id,rr.storage_key AS receipt_storage_key,
    (rr.id IS NOT NULL) AS has_receipt
    FROM payout_intents pi JOIN tenants t ON t.id=pi.tenant_id JOIN circle_configurations c ON c.id=t.configuration_id
    JOIN tenant_members tm ON tm.id=pi.recipient_member_id JOIN users u ON u.id=tm.user_id
    LEFT JOIN contribution_periods cp ON cp.tenant_id=pi.tenant_id AND cp.period_number=pi.collection_position
    LEFT JOIN payouts p ON p.payout_intent_id=pi.id
    LEFT JOIN LATERAL(SELECT id,storage_key FROM receipts WHERE payout_id=p.id ORDER BY created_at DESC LIMIT 1) rr ON TRUE
    WHERE t.branch_id=$1 AND ($2::uuid IS NULL OR t.id=$2) ORDER BY pi.created_at DESC LIMIT 500`,[branchId,tenantId]);
  const intents=await Promise.all(result.rows.map(async r=>({
    ...r,tenantId:r.tenant_id,recipientUserId:r.recipient_user_id,recipientName:r.recipient_name,
    tenantName:r.configuration_name,cycle:r.collection_position,tenure:r.tenant_sequence,recipientSlot:r.collection_position,dueDate:r.due_at,
    grossPence:r.gross_pool_pence,tvcAdjustmentPence:r.tvc_adjustment_pence,potAfterTvcPence:r.amount_after_tvc_pence,
    platformFeePence:r.platform_fee_pence,netAmountGbp:(Number(r.net_payout_pence)/100).toFixed(2),
    state:r.status==='paid'?'CONFIRMED':r.status==='approved'&&r.has_receipt?'RECEIPT_UPLOADED':String(r.status).toUpperCase(),
    hasReceipt:Boolean(r.has_receipt),reference:r.payment_reference||r.id,
    payoutReceiptUrl:r.receipt_storage_key?await getPresignedDownloadUrl(r.receipt_storage_key,300):null,
  })));
  res.json({ok:true,data:{intents,total:result.rowCount}});
}));


router.get('/branch-admin/circle-configurations', requireAuth, asyncRoute(async(req,res)=>{
  const branchId=await branchForUser(req);
  const result=await pool.query(`SELECT cc.id,cc.branch_id,cc.name,cc.contribution_amount_pence,cc.frequency,cc.max_co_savers,
    cc.collection_positions,cc.duration_periods,cc.status,cc.public_join_enabled,cc.maintenance_fee_bps,cc.created_at,
    COUNT(t.id)::int AS tenant_count,COUNT(t.id) FILTER(WHERE t.status='filling')::int AS filling_count
    FROM circle_configurations cc LEFT JOIN tenants t ON t.configuration_id=cc.id
    WHERE cc.branch_id=$1 GROUP BY cc.id ORDER BY cc.created_at DESC`,[branchId]);
  res.json({ok:true,data:result.rows.map(r=>({...r,branchId:r.branch_id,contributionAmountPence:r.contribution_amount_pence,
    contributionFrequency:String(r.frequency).toUpperCase(),memberCapacity:r.max_co_savers,capacity:r.max_co_savers,
    collectionPositions:r.collection_positions,durationPeriods:r.duration_periods,tenantCount:r.tenant_count,fillingCount:r.filling_count,
    maintenanceFeeBps:r.maintenance_fee_bps,publicJoinEnabled:r.public_join_enabled}))});
}));


async function currentSaverTenant(userId:string){
 const result=await pool.query(`SELECT t.id AS tenant_id,t.branch_id,t.status,t.tenant_sequence,t.capacity,t.activated_at,t.schedule_start_at,t.schedule_end_at,
   tm.id AS member_id,tm.position,c.name AS configuration_name,c.contribution_amount_pence,c.frequency,c.duration_periods,c.maintenance_fee_bps
   FROM tenant_members tm JOIN tenants t ON t.id=tm.tenant_id JOIN circle_configurations c ON c.id=t.configuration_id
   WHERE tm.user_id=$1 AND tm.registration_status='registered'
   ORDER BY tm.joined_at DESC LIMIT 1`,[userId]);
 return result.rows[0]||null;
}
router.get('/tenants/me',requireAuth,asyncRoute(async(req,res)=>{
 const me=await currentSaverTenant(req.auth!.userId);
 if(!me){res.json({ok:true,data:null});return;}
 const [,payouts,periods]=await Promise.all([
  pool.query(`SELECT tm.id,tm.position,u.full_name,tm.user_id,COALESCE(c.amount_pence,0)::text AS contribution_amount_pence,c.status AS contribution_status
    FROM tenant_members tm JOIN users u ON u.id=tm.user_id
    LEFT JOIN contributions c ON c.tenant_member_id=tm.id AND c.period_id=(
      SELECT cp.id FROM contribution_periods cp WHERE cp.tenant_id=$1
      ORDER BY CASE WHEN cp.status='completed' AND NOT EXISTS(SELECT 1 FROM payout_intents pi WHERE pi.tenant_id=cp.tenant_id AND pi.collection_position=cp.period_number AND pi.status='paid') THEN 0 WHEN cp.status='open' THEN 1 ELSE 2 END,
        CASE WHEN cp.status='scheduled' THEN cp.period_number END ASC, cp.period_number DESC LIMIT 1)
    WHERE tm.tenant_id=$1 AND tm.registration_status='registered' ORDER BY tm.position`,[me.tenant_id]),
  pool.query(`SELECT pi.*,tm.position,u.full_name FROM payout_intents pi JOIN tenant_members tm ON tm.id=pi.recipient_member_id
    JOIN users u ON u.id=tm.user_id WHERE pi.tenant_id=$1 ORDER BY pi.collection_position`,[me.tenant_id]),
  pool.query(`SELECT cp.period_number,cp.status,cp.due_at, EXISTS(SELECT 1 FROM payout_intents pi WHERE pi.tenant_id=cp.tenant_id AND pi.collection_position=cp.period_number AND pi.status='paid') AS payout_paid FROM contribution_periods cp WHERE cp.tenant_id=$1 ORDER BY cp.period_number`,[me.tenant_id])
 ]);
 const statusMap:Record<string,string>={filling:'FILLING',awaiting_verification:'AWAITING_VERIFICATION',active:'ACTIVE',completed:'COMPLETED',suspended:'SUSPENDED',cancelled:'CANCELLED'};
 const currentPeriod=periods.rows.find(p=>p.status==='completed'&&!p.payout_paid)||periods.rows.find(p=>p.status==='open')||periods.rows.find(p=>p.status==='scheduled')||periods.rows[0];
 const myPayout=payouts.rows.find(p=>Number(p.collection_position)===Number(me.position) && Number(p.collection_position)===Number(currentPeriod?.period_number));
 res.json({ok:true,data:{
  tenant:{id:me.tenant_id,name:me.configuration_name,status:statusMap[me.status]||String(me.status).toUpperCase(),
    currentCycle:currentPeriod?.period_number||1,currentTenure:me.tenant_sequence,memberCapacity:me.capacity,
    contributionAmountPence:me.contribution_amount_pence,frequency:String(me.frequency).toUpperCase(),
    renewalState:me.status==='renewal_voting'?'VOTING':me.status==='completed'?'COMPLETED':'NONE'},
  mySlot:me.position,cycleComplete:Boolean(myPayout),
  payoutIntent:myPayout?{id:myPayout.id,recipientSlot:myPayout.position,recipientName:myPayout.full_name,
   isMyTurn:Number(myPayout.position)===Number(me.position),grossPence:myPayout.gross_pool_pence,
   tvcAdjustmentPence:myPayout.tvc_adjustment_pence,potAfterTvcPence:myPayout.amount_after_tvc_pence,
   platformFeeBps:myPayout.platform_fee_bps,platformFeePence:myPayout.platform_fee_pence,netAmountPence:myPayout.net_payout_pence,
   netAmountGbp:(Number(myPayout.net_payout_pence)/100).toFixed(2)}:null
 }});
}));
router.get('/tenants/me/contributions',requireAuth,asyncRoute(async(req,res)=>{
 const me=await currentSaverTenant(req.auth!.userId);
 if(!me){res.json({ok:true,data:{members:[]}});return;}
 const result=await pool.query(`SELECT tm.id,tm.position,u.full_name,tm.user_id,
   c.amount_pence::text AS amount_pence,c.status,c.payment_reference,
   (c.id IS NOT NULL) AS has_contribution,
   (c.id IS NOT NULL AND EXISTS(SELECT 1 FROM receipts r WHERE r.contribution_id=c.id)) AS has_receipt
   FROM tenant_members tm JOIN users u ON u.id=tm.user_id
   LEFT JOIN contributions c ON c.tenant_member_id=tm.id AND c.period_id=(
     SELECT cp.id FROM contribution_periods cp WHERE cp.tenant_id=$1 AND cp.status IN('open','completed')
       AND (cp.status='open' OR NOT EXISTS(SELECT 1 FROM payout_intents pi WHERE pi.tenant_id=cp.tenant_id AND pi.collection_position=cp.period_number AND pi.status='paid'))
       ORDER BY cp.period_number LIMIT 1)
   WHERE tm.tenant_id=$1 AND tm.registration_status='registered' ORDER BY tm.position`,[me.tenant_id]);
 res.json({ok:true,data:{members:result.rows.map(r=>({slotNumber:r.position,fullName:r.full_name,isMe:r.user_id===req.auth!.userId,
  contributionAmountPence:r.amount_pence,intentState:r.status==='reconciled'||r.status==='received'?'CONFIRMED':r.status==='failed'?'FAILED':'PENDING',
  hasReceipt:Boolean(r.has_receipt),reference:r.payment_reference}))}});
}));
router.get('/tenants/me/ledger',requireAuth,asyncRoute(async(req,res)=>{
 const me=await currentSaverTenant(req.auth!.userId);
 if(!me){res.json({ok:true,data:[]});return;}
 const result=await pool.query(`SELECT lt.id,lt.transaction_type,lt.amount_pence::text AS amount_pence,lt.external_reference,lt.reference_type,lt.occurred_at
  FROM ledger_transactions lt WHERE lt.tenant_id=$1 AND (
   (lt.reference_type='contribution' AND EXISTS(SELECT 1 FROM contributions c JOIN tenant_members tm ON tm.id=c.tenant_member_id WHERE c.id=lt.reference_id AND tm.user_id=$2))
   OR (lt.reference_type='payout_intent' AND EXISTS(SELECT 1 FROM payout_intents pi JOIN tenant_members tm ON tm.id=pi.recipient_member_id WHERE pi.id=lt.reference_id AND tm.user_id=$2)))
  ORDER BY lt.occurred_at DESC LIMIT 200`,[me.tenant_id,req.auth!.userId]);
 res.json({ok:true,data:result.rows.map(r=>({id:r.id,entryType:r.transaction_type==='contribution_received'?'CREDIT':'DEBIT',
  amountPence:r.amount_pence,reference:r.external_reference||r.reference_type,createdAt:r.occurred_at}))});
}));
router.get('/tenants/me/payouts',requireAuth,asyncRoute(async(req,res)=>{
 const me=await currentSaverTenant(req.auth!.userId);
 if(!me){res.json({ok:true,data:[]});return;}
 const result=await pool.query(`SELECT pi.*,tm.position,u.full_name,p.status AS payment_status,cp.due_at
  FROM payout_intents pi JOIN tenant_members tm ON tm.id=pi.recipient_member_id JOIN users u ON u.id=tm.user_id
  LEFT JOIN payouts p ON p.payout_intent_id=pi.id
  LEFT JOIN contribution_periods cp ON cp.tenant_id=pi.tenant_id AND cp.period_number=pi.collection_position
  WHERE pi.tenant_id=$1 ORDER BY pi.collection_position`,[me.tenant_id]);
 res.json({ok:true,data:result.rows.map(r=>({id:r.id,cycle:r.collection_position,tenure:me.tenant_sequence,
  tenantName:me.configuration_name,recipientName:r.full_name,dueDate:r.due_at,createdAt:r.created_at,
  state:String(r.status==='paid'?'CONFIRMED':r.status).toUpperCase(),grossPence:r.gross_pool_pence,
  tvcAdjustmentPence:r.tvc_adjustment_pence,potAfterTvcPence:r.amount_after_tvc_pence,
  platformFeePence:r.platform_fee_pence,netAmountGbp:(Number(r.net_payout_pence)/100).toFixed(2),
  reference:r.payment_reference||r.id}))});
}));
router.get('/tenants/me/payouts/me',requireAuth,asyncRoute(async(req,res)=>{
 const me=await currentSaverTenant(req.auth!.userId);
 if(!me){res.json({ok:true,data:[]});return;}
 const result=await pool.query(`SELECT pi.*,p.status AS payment_status,p.payment_reference,cp.due_at
  FROM payout_intents pi LEFT JOIN payouts p ON p.payout_intent_id=pi.id
  LEFT JOIN contribution_periods cp ON cp.tenant_id=pi.tenant_id AND cp.period_number=pi.collection_position
  WHERE pi.tenant_id=$1 AND pi.recipient_member_id=$2 ORDER BY pi.created_at DESC`,[me.tenant_id,me.member_id]);
 res.json({ok:true,data:result.rows.map(r=>({id:r.id,reference:r.payment_reference||r.id,tenantName:me.configuration_name,
  tenure:me.tenant_sequence,cycle:r.collection_position,netAmountGbp:(Number(r.net_payout_pence)/100).toFixed(2),
  platformFeePence:r.platform_fee_pence,grossPence:r.gross_pool_pence,tvcAdjustmentPence:r.tvc_adjustment_pence,
  state:String(r.status==='paid'?'CONFIRMED':r.status).toUpperCase(),dueDate:r.due_at}))});
}));
router.get('/tenants/me/renewal',requireAuth,asyncRoute(async(req,res)=>{
 const me=await currentSaverTenant(req.auth!.userId);
 if(!me){res.json({ok:true,data:null});return;}
 const result=await pool.query(`SELECT t.status,t.renewal_deadline_at,t.renewed_to_tenant_id,v.vote
  FROM tenants t LEFT JOIN tenant_renewal_votes v ON v.tenant_id=t.id AND v.user_id=$2 WHERE t.id=$1`,[me.tenant_id,req.auth!.userId]);
 const r=result.rows[0];res.json({ok:true,data:{status:{renewalState:r.status==='renewal_voting'?'VOTING':r.status==='completed'?'RENEWED':String(r.status).toUpperCase()},
  myVote:r.vote?String(r.vote).toUpperCase():'PENDING',renewalDeadline:r.renewal_deadline_at}});
}));
router.post('/tenants/me/renewal/vote',requireAuth,asyncRoute(async(req,res)=>{
 const me=await currentSaverTenant(req.auth!.userId);
 if(!me)throw new AppError({code:'TENANT_MEMBERSHIP_NOT_FOUND',httpStatus:404,message:'No current circle membership'});
 const vote=z.enum(['YES','NO','continue','end']).parse(req.body.vote);
 const result=await pool.query(`SELECT id FROM tenants WHERE id=$1 AND status='renewal_voting'`,[me.tenant_id]);
 if(!result.rowCount)throw new AppError({code:'RENEWAL_NOT_OPEN',httpStatus:409,message:'Renewal voting is not open'});
 const saved=await pool.query(`INSERT INTO tenant_renewal_votes(tenant_id,tenant_member_id,user_id,vote)
  VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id,user_id) DO UPDATE SET vote=EXCLUDED.vote,voted_at=NOW() RETURNING vote`,
  [me.tenant_id,me.member_id,req.auth!.userId,(vote==='YES'||vote==='continue')?'continue':'end']);
 res.json({ok:true,data:{vote:saved.rows[0].vote}});
}));


router.get('/branch-admin/kyc',requireAuth,asyncRoute(async(req,res)=>{
 const branchId=await branchForUser(req);
 const requestedStatus=req.query.status?String(req.query.status).toLowerCase():null;
 const tenantId=req.query.tenantId?z.string().uuid().parse(req.query.tenantId):null;
 const configurationId=req.query.configurationId?z.string().uuid().parse(req.query.configurationId):null;
 const limit=z.coerce.number().int().min(1).max(100).default(100).parse(req.query.limit);
 const offset=z.coerce.number().int().min(0).max(1000000).default(0).parse(req.query.offset);
 const result=await pool.query(`SELECT COUNT(*) OVER()::int AS total_count,kr.id,kr.user_id,tm.user_id AS member_user_id,
   kr.tenant_member_id,kr.status,kr.provider,kr.provider_reference,kr.submitted_at,kr.reviewed_at,
   kr.legal_name,kr.account_name,kr.bank_name,kr.sort_code_ciphertext,kr.account_number_ciphertext,
   kr.selfie_storage_key,u.full_name,u.phone_e164,t.id AS tenant_id,t.tenant_sequence,tm.position,
   c.name AS configuration_name
   FROM tenants t
   JOIN circle_configurations c ON c.id=t.configuration_id
   JOIN tenant_members tm ON tm.tenant_id=t.id AND tm.registration_status='registered'
   JOIN users u ON u.id=tm.user_id
   LEFT JOIN LATERAL(
     SELECT k.* FROM kyc_records k WHERE k.tenant_member_id=tm.id
     ORDER BY k.submitted_at DESC NULLS LAST,k.created_at DESC LIMIT 1
   ) kr ON TRUE
   WHERE t.branch_id=$1 AND ($2::uuid IS NULL OR t.id=$2) AND ($3::uuid IS NULL OR t.configuration_id=$3)
    AND ($4::text IS NULL OR $4='all'
      OR ($4='pending' AND COALESCE(kr.status,'not_submitted') IN('pending','submitted','under_review'))
      OR ($4='not_submitted' AND kr.id IS NULL)
      OR LOWER(COALESCE(kr.status,'not_submitted'))=$4)
   ORDER BY kr.submitted_at DESC NULLS LAST,tm.joined_at ASC LIMIT $5 OFFSET $6`,
  [branchId,tenantId,configurationId,requestedStatus,limit,offset]);
 const submissions=await Promise.all(result.rows.map(async r=>({...r,
  id:r.id||null,
  status:!r.id?'NOT_SUBMITTED':['pending','submitted'].includes(String(r.status).toLowerCase())?'PENDING':
   String(r.status).toLowerCase()==='under_review'?'UNDER_REVIEW':String(r.status).toUpperCase(),
  userId:r.member_user_id,fullName:r.full_name,phone:r.phone_e164,tenantId:r.tenant_id,
  tenantSequence:r.tenant_sequence,position:r.position,configurationName:r.configuration_name,
  tenantName:r.configuration_name,legalName:r.legal_name,accountName:r.account_name,bankName:r.bank_name,
  sortCode:r.sort_code_ciphertext?decryptSensitiveField(r.sort_code_ciphertext):null,
  accountNumber:r.account_number_ciphertext?decryptSensitiveField(r.account_number_ciphertext):null,
  selfieUrl:r.selfie_storage_key?await getPresignedDownloadUrl(r.selfie_storage_key,300):null,
  createdAt:r.submitted_at,updatedAt:r.reviewed_at
 })));
 res.json({ok:true,data:{submissions,total:Number(result.rows[0]?.total_count||0),limit,offset}});
}));
async function reviewLegacyKyc(req:Request,res:Response,decision:'approved'|'rejected'){
 const id=z.string().uuid().parse(req.params.id);
 const reason=decision==='rejected'?z.string().trim().min(5).max(500).parse(req.body.reason):null;
 const client=await pool.connect();
 let responseData:any;
 try{
  await client.query('BEGIN');
  const found=await client.query(`SELECT kr.id,kr.status,kr.tenant_member_id,t.id AS tenant_id,t.branch_id,
    t.capacity,t.configuration_id,t.status AS tenant_status,kr.user_id
   FROM kyc_records kr JOIN tenant_members tm ON tm.id=kr.tenant_member_id
   JOIN tenants t ON t.id=tm.tenant_id WHERE kr.id=$1::uuid FOR UPDATE OF kr,tm,t`,[id]);
  const row=found.rows[0];
  if(!row)throw new AppError({code:'KYC_NOT_FOUND',httpStatus:404,message:'KYC submission not found'});
  if(req.auth!.role!=='BRANCH_ADMIN')throw new AppError({code:'BRANCH_ADMIN_REQUIRED',httpStatus:403,message:'Only the Branch Admin can review saver KYC'});
  const access=await client.query("SELECT 1 FROM branch_admins WHERE branch_id=$1::uuid AND user_id=$2::uuid AND status='active'",[row.branch_id,req.auth!.userId]);
  if(!access.rowCount)throw new AppError({code:'BRANCH_FORBIDDEN',httpStatus:403,message:'You cannot review KYC for this community'});
  if(!['submitted','under_review'].includes(row.status))throw new AppError({code:'KYC_ALREADY_REVIEWED',httpStatus:409,message:'This KYC submission has already been decided'});
  await client.query("UPDATE kyc_records SET status=$1,reviewed_at=NOW(),reviewed_by_user_id=$2::uuid WHERE id=$3::uuid",[decision,req.auth!.userId,id]);
  await client.query(decision==='approved'
   ? "UPDATE tenant_members SET onboarding_status='approved',verification_status='approved',verified_at=NOW() WHERE id=$1::uuid"
   : "UPDATE tenant_members SET onboarding_status='rejected',verification_status='rejected',verified_at=NULL WHERE id=$1::uuid",[row.tenant_member_id]);
  await client.query(`INSERT INTO lifecycle_events(branch_id,tenant_id,actor_user_id,entity_type,entity_id,event_type,previous_state,new_state,metadata)
   VALUES($1::uuid,$2::uuid,$3::uuid,'kyc_record',$4::uuid,$5,$6,$7,$8::jsonb)`,
   [row.branch_id,row.tenant_id,req.auth!.userId,id,decision==='approved'?'kyc_branch_approved':'kyc_branch_rejected',row.status,decision,JSON.stringify({reason})]);

  let activated=false;
  let activationBlockedReason:string|null=null;
  if(decision==='approved' && row.tenant_status==='awaiting_verification'){
   const counts=await client.query(`SELECT
     COUNT(*) FILTER(WHERE tm.registration_status='registered')::int AS occupied,
     COUNT(*) FILTER(WHERE tm.registration_status='registered' AND tm.onboarding_status='approved'
       AND tm.verification_status='approved' AND u.phone_verified_at IS NOT NULL)::int AS eligible
    FROM tenant_members tm JOIN users u ON u.id=tm.user_id WHERE tm.tenant_id=$1::uuid`,[row.tenant_id]);
   const occupied=Number(counts.rows[0].occupied),eligible=Number(counts.rows[0].eligible);
   if(occupied===Number(row.capacity) && eligible===Number(row.capacity)){
    const config=await client.query("SELECT frequency,duration_periods FROM circle_configurations WHERE id=$1::uuid",[row.configuration_id]);
    if(!config.rowCount)throw new AppError({code:'CONFIGURATION_NOT_FOUND',httpStatus:500,message:'Circle configuration could not be loaded'});
    const frequency=config.rows[0].frequency,duration=Number(config.rows[0].duration_periods);
    await client.query(`UPDATE tenants SET status='active',activated_at=NOW(),schedule_start_at=NOW(),
      schedule_end_at=NOW()+CASE WHEN $2='weekly' THEN make_interval(weeks=>$3) ELSE make_interval(months=>$3) END
      WHERE id=$1::uuid AND status='awaiting_verification'`,[row.tenant_id,frequency,duration]);
    await client.query(`INSERT INTO contribution_periods(tenant_id,period_number,period_start_at,due_at,period_end_at)
      SELECT $1::uuid,n,
       activation_time+CASE WHEN $2='weekly' THEN make_interval(weeks=>n-1) ELSE make_interval(months=>n-1) END,
       activation_time+CASE WHEN $2='weekly' THEN make_interval(weeks=>n) ELSE make_interval(months=>n) END,
       activation_time+CASE WHEN $2='weekly' THEN make_interval(weeks=>n) ELSE make_interval(months=>n) END
      FROM generate_series(1,$3::integer) AS periods(n)
      CROSS JOIN (SELECT activated_at AS activation_time FROM tenants WHERE id=$1::uuid) activation
      ON CONFLICT(tenant_id,period_number) DO NOTHING`,[row.tenant_id,frequency,duration]);
    await client.query("UPDATE contribution_periods SET status='open' WHERE tenant_id=$1::uuid AND period_number=1 AND status='scheduled'",[row.tenant_id]);
    await client.query(`INSERT INTO lifecycle_events(branch_id,tenant_id,actor_user_id,entity_type,entity_id,event_type,previous_state,new_state,metadata)
      VALUES($1::uuid,$2::uuid,$3::uuid,'tenant',$2::uuid,'tenant_activated','awaiting_verification','active',$4::jsonb)`,
      [row.branch_id,row.tenant_id,req.auth!.userId,JSON.stringify({capacity:row.capacity,durationPeriods:duration,frequency,trigger:'final_saver_kyc_approval'})]);
    await client.query(`INSERT INTO notifications(user_id,tenant_id,channel,notification_type,payload,status,sent_at)
      SELECT user_id,$1::uuid,'in_app','tenant.activated',$2::jsonb,'sent',NOW()
      FROM tenant_members WHERE tenant_id=$1::uuid AND registration_status='registered'`,
      [row.tenant_id,JSON.stringify({capacity:row.capacity,durationPeriods:duration,frequency})]);
    activated=true;
   }else{
    activationBlockedReason=occupied!==Number(row.capacity)
     ? 'The circle must be full before activation'
     : 'One or more members are missing approved KYC or verified phone status';
   }
  }
  await client.query(`INSERT INTO notifications(user_id,tenant_id,channel,notification_type,payload,status,sent_at)
    VALUES($1::uuid,$2::uuid,'in_app',$3,$4::jsonb,'sent',NOW())`,
    [row.user_id,row.tenant_id,decision==='rejected'?'kyc.rejected':'kyc.approved',JSON.stringify({kycId:id,status:decision,reason,tenantActivated:activated})]);
  responseData={id,status:decision.toUpperCase(),tenantActivated:activated,activationBlockedReason};
  await client.query('COMMIT');
 }catch(error){await client.query('ROLLBACK');throw error;}
 finally{client.release();}
 res.json({ok:true,data:responseData});
}
router.patch('/branch-admin/kyc/:id/approve',requireAuth,asyncRoute(async(req,res)=>{await reviewLegacyKyc(req,res,'approved');}));
router.patch('/branch-admin/kyc/:id/reject',requireAuth,asyncRoute(async(req,res)=>{await reviewLegacyKyc(req,res,'rejected');}));
router.patch('/super-admin/kyc/:id/approve',requireAuth,asyncRoute(async(req,_res)=>{
 superAdminOnly(req);
 throw new AppError({code:'SAVER_KYC_BRANCH_ADMIN_ONLY',httpStatus:403,message:'Saver KYC is reviewed and approved only by the Branch Admin. Super Admin approval is reserved for Branch Admin KYC.'});
}));


function superAdminOnly(req:Request){if(req.auth!.role!=='SUPER_ADMIN')throw new AppError({code:'SUPER_ADMIN_REQUIRED',httpStatus:403,message:'Only a Super Admin can access this resource'});}
router.get('/super-admin/stats/fee-revenue',requireAuth,asyncRoute(async(req,res)=>{
 superAdminOnly(req);
 const months=z.coerce.number().int().min(1).max(36).default(12).parse(req.query.months);
 const result=await pool.query(`SELECT to_char(m.month_start,'YYYY-MM') AS month,
   COALESCE(SUM(f.amount_pence) FILTER(WHERE f.status='approved'),0)::text AS fees_paid_pence
  FROM generate_series(date_trunc('month',NOW())-make_interval(months=>$1::int-1),date_trunc('month',NOW()),interval '1 month') m(month_start)
  LEFT JOIN platform_maintenance_fee_payments f ON date_trunc('month',f.reviewed_at)=m.month_start AND f.status='approved'
  GROUP BY m.month_start ORDER BY m.month_start`,[months]);
 res.json({ok:true,data:result.rows.map(r=>({month:r.month,feesPaidPence:r.fees_paid_pence,feesGbp:(Number(r.fees_paid_pence)/100).toFixed(2)}))});
}));
router.get('/super-admin/stats/fees-by-branch',requireAuth,asyncRoute(async(req,res)=>{
 superAdminOnly(req);
 const result=await pool.query(`SELECT b.id AS branch_id,b.name AS branch_name,
  COALESCE(SUM(f.amount_pence) FILTER(WHERE f.status='approved'),0)::text AS fees_paid_pence
  FROM branches b LEFT JOIN tenants t ON t.branch_id=b.id
  LEFT JOIN payout_intents pi ON pi.tenant_id=t.id
  LEFT JOIN platform_maintenance_fee_payments f ON f.payout_intent_id=pi.id AND f.status='approved'
  GROUP BY b.id,b.name ORDER BY SUM(f.amount_pence) DESC NULLS LAST,b.name`);
 res.json({ok:true,data:result.rows.map(r=>({branchId:r.branch_id,branchName:r.branch_name,feesPaidPence:r.fees_paid_pence}))});
}));
router.get('/super-admin/branches/:branchId',requireAuth,asyncRoute(async(req,res)=>{
 superAdminOnly(req);const id=z.string().uuid().parse(req.params.branchId);
 const result=await pool.query(`SELECT b.id,b.name,b.slug,b.status,b.contact_email,b.contact_phone,b.description,b.created_at,
  u.full_name AS admin_name,COALESCE(kr.status,'not_submitted') AS admin_kyc_status
  FROM branches b LEFT JOIN LATERAL(SELECT user_id FROM branch_admins WHERE branch_id=b.id AND status='active' ORDER BY created_at LIMIT 1) ba ON TRUE
  LEFT JOIN users u ON u.id=ba.user_id
  LEFT JOIN LATERAL(SELECT status FROM kyc_records WHERE branch_id=b.id AND tenant_member_id IS NULL ORDER BY created_at DESC LIMIT 1) kr ON TRUE
  WHERE b.id=$1`,[id]);
 if(!result.rowCount)throw new AppError({code:'BRANCH_NOT_FOUND',httpStatus:404,message:'Branch not found'});
 const r=result.rows[0];res.json({ok:true,data:{...r,adminName:r.admin_name,contactEmail:r.contact_email,
  onboardingStatus:r.status==='active'?'APPROVED':r.status==='rejected'?'REJECTED':'PENDING',
  adminKycStatus:['submitted','under_review'].includes(String(r.admin_kyc_status).toLowerCase())?'PENDING':String(r.admin_kyc_status).toUpperCase()}});
}));
router.get('/super-admin/tenants/all',requireAuth,asyncRoute(async(req,res)=>{
 superAdminOnly(req);
 const result=await pool.query(`SELECT t.id,c.name AS name,b.name AS branch_name,u.full_name AS admin_name,
  t.status,t.tenant_sequence AS current_tenure,t.capacity,
  COALESCE(
    (SELECT MIN(cp.period_number) FROM contribution_periods cp WHERE cp.tenant_id=t.id AND cp.status IN('open','completed')
      AND NOT EXISTS(SELECT 1 FROM payout_intents pi WHERE pi.tenant_id=t.id AND pi.collection_position=cp.period_number AND pi.status='paid')),
    (SELECT MIN(cp.period_number) FROM contribution_periods cp WHERE cp.tenant_id=t.id AND cp.status='scheduled'),
    (SELECT MAX(cp.period_number) FROM contribution_periods cp WHERE cp.tenant_id=t.id),1) AS current_cycle,
  (SELECT COUNT(*)::int FROM tenant_members WHERE tenant_id=t.id AND registration_status='registered') AS member_count
  FROM tenants t JOIN branches b ON b.id=t.branch_id JOIN circle_configurations c ON c.id=t.configuration_id
  LEFT JOIN LATERAL(SELECT ba.user_id FROM branch_admins ba WHERE ba.branch_id=b.id AND ba.status='active' ORDER BY ba.created_at LIMIT 1) ba ON TRUE
  LEFT JOIN users u ON u.id=ba.user_id ORDER BY t.created_at DESC LIMIT 1000`);
 res.json({ok:true,data:result.rows.map(r=>({...r,status:String(r.status).toUpperCase()}))});
}));
router.get('/super-admin/tenants/by-branch/:branchId',requireAuth,asyncRoute(async(req,res)=>{
 superAdminOnly(req);const id=z.string().uuid().parse(req.params.branchId);
 const result=await pool.query(`SELECT t.id,c.name AS name,t.status,t.tenant_sequence AS current_tenure,t.capacity,
  COALESCE(
    (SELECT MIN(cp.period_number) FROM contribution_periods cp WHERE cp.tenant_id=t.id AND cp.status IN('open','completed')
      AND NOT EXISTS(SELECT 1 FROM payout_intents pi WHERE pi.tenant_id=t.id AND pi.collection_position=cp.period_number AND pi.status='paid')),
    (SELECT MIN(cp.period_number) FROM contribution_periods cp WHERE cp.tenant_id=t.id AND cp.status='scheduled'),
    (SELECT MAX(cp.period_number) FROM contribution_periods cp WHERE cp.tenant_id=t.id),1) AS current_cycle,
  (SELECT COUNT(*)::int FROM tenant_members WHERE tenant_id=t.id AND registration_status='registered') AS member_count
  FROM tenants t JOIN circle_configurations c ON c.id=t.configuration_id WHERE t.branch_id=$1 ORDER BY t.created_at DESC LIMIT 500`,[id]);
 res.json({ok:true,data:{tenants:result.rows.map(r=>({...r,status:String(r.status).toUpperCase(),currentCycle:r.current_cycle,memberCount:r.member_count}))}});
}));
router.get('/super-admin/stats',requireAuth,asyncRoute(async(req,res)=>{
 superAdminOnly(req);
 const [branches,tenants,members,contributions,payouts,kyc]=await Promise.all([
  pool.query(`SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE status='active')::int AS active,
   COUNT(*) FILTER(WHERE status='pending')::int AS pending FROM branches`),
  pool.query(`SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE status='active')::int AS active FROM tenants`),
  pool.query(`SELECT COUNT(DISTINCT user_id)::int AS total FROM tenant_members WHERE registration_status='registered'`),
  pool.query(`SELECT COALESCE(SUM(amount_pence) FILTER(WHERE status IN('received','reconciled')),0)::numeric/100 AS this_month_gbp
   FROM contributions WHERE created_at>=date_trunc('month',NOW())`),
  pool.query(`SELECT
   (SELECT COUNT(*)::int FROM platform_maintenance_fee_payments WHERE status='pending') AS pending_fees,
   COALESCE((SELECT SUM(net_payout_pence) FROM payout_intents WHERE status='paid' AND created_at>=date_trunc('month',NOW())),0)::numeric/100 AS this_month_gbp,
   COALESCE((SELECT SUM(amount_pence) FROM platform_maintenance_fee_payments WHERE status='approved'),0)::numeric/100 AS total_fees_gbp`),
  pool.query("SELECT COUNT(*)::int AS pending FROM kyc_records WHERE branch_id IS NOT NULL AND tenant_member_id IS NULL AND status IN('submitted','under_review')")
 ]);
 res.json({ok:true,data:{branches:{...branches.rows[0],pendingKyc:kyc.rows[0].pending},tenants:tenants.rows[0],members:members.rows[0],
  contributions:{thisMonthGbp:Number(contributions.rows[0].this_month_gbp||0).toFixed(2)},
  payouts:{pendingFees:payouts.rows[0].pending_fees,thisMonthGbp:Number(payouts.rows[0].this_month_gbp||0).toFixed(2)},
  kyc:{pending:kyc.rows[0].pending}}});
}));
router.get('/super-admin/stats/analytics',requireAuth,asyncRoute(async(req,res)=>{
 superAdminOnly(req);
 const [contrib,payout,branches,activity]=await Promise.all([
  pool.query("SELECT COUNT(*)::int AS count,COALESCE(SUM(amount_pence),0)::numeric/100 AS gbp FROM contributions WHERE status IN('received','reconciled')"),
  pool.query("SELECT COUNT(*)::int AS count,COALESCE(SUM(net_payout_pence),0)::numeric/100 AS gbp FROM payout_intents WHERE status='paid'"),
  pool.query(`SELECT b.name,COALESCE(SUM(c.amount_pence) FILTER(WHERE c.status IN('received','reconciled')),0)::numeric/100 AS total_gbp,
    COUNT(DISTINCT c.id) FILTER(WHERE c.status IN('received','reconciled'))::int AS contribution_count
   FROM branches b LEFT JOIN tenants t ON t.branch_id=b.id LEFT JOIN contributions c ON c.tenant_id=t.id
   GROUP BY b.id,b.name ORDER BY total_gbp DESC LIMIT 10`),
  pool.query(`SELECT * FROM (
    SELECT 'Contribution'::text AS type,u.full_name AS name,COALESCE(c.payment_reference,c.id::text) AS reference,
      c.amount_pence::numeric/100 AS amount_gbp,COALESCE(c.reconciled_at,c.received_at,c.created_at) AS date
    FROM contributions c JOIN tenant_members tm ON tm.id=c.tenant_member_id JOIN users u ON u.id=tm.user_id
    WHERE c.status IN('received','reconciled')
    UNION ALL
    SELECT 'Payout'::text AS type,u.full_name AS name,COALESCE(p.payment_reference,pi.id::text) AS reference,
      pi.net_payout_pence::numeric/100 AS amount_gbp,COALESCE(p.paid_at,p.created_at) AS date
    FROM payouts p JOIN payout_intents pi ON pi.id=p.payout_intent_id
    JOIN tenant_members tm ON tm.id=pi.recipient_member_id JOIN users u ON u.id=tm.user_id
    WHERE p.status='paid'
  ) activity ORDER BY date DESC LIMIT 20`)
 ]);
 res.json({ok:true,data:{totalContributionsGbp:Number(contrib.rows[0].gbp).toFixed(2),totalContributionsCount:contrib.rows[0].count,
  totalPayoutsGbp:Number(payout.rows[0].gbp).toFixed(2),totalPayoutsCount:payout.rows[0].count,
  topBranches:branches.rows.map(r=>({name:r.name,totalGbp:Number(r.total_gbp).toFixed(2),count:r.contribution_count})),
  recentActivity:activity.rows.map(r=>({type:r.type,name:r.name,reference:r.reference,amountGbp:Number(r.amount_gbp).toFixed(2),date:r.date}))}});
}));
router.get('/super-admin/stats/fee-revenue',requireAuth,asyncRoute(async(req,res)=>{
 superAdminOnly(req);const months=z.coerce.number().int().min(1).max(24).default(6).parse(req.query.months);
 const result=await pool.query(`SELECT to_char(m.month,'YYYY-MM') AS month,
  COALESCE(SUM(pi.platform_fee_pence) FILTER(WHERE pi.status='paid'),0)::numeric/100 AS fees_gbp
  FROM generate_series(date_trunc('month',NOW())-($1::int-1)*interval '1 month',date_trunc('month',NOW()),interval '1 month') m(month)
  LEFT JOIN payout_intents pi ON date_trunc('month',pi.created_at)=m.month GROUP BY m.month ORDER BY m.month`,[months]);
 res.json({ok:true,data:result.rows.map(r=>({month:r.month,feesGbp:Number(r.fees_gbp).toFixed(2)}))});
}));
router.get('/super-admin/stats/fees-by-branch',requireAuth,asyncRoute(async(req,res)=>{
 superAdminOnly(req);const result=await pool.query(`SELECT b.id,b.name,COALESCE(SUM(pi.platform_fee_pence) FILTER(WHERE pi.status='paid'),0)::text AS fees_pence,COALESCE(SUM(pi.platform_fee_pence) FILTER(WHERE pi.status='paid'),0)::numeric/100 AS fees_gbp
  FROM branches b LEFT JOIN tenants t ON t.branch_id=b.id LEFT JOIN payout_intents pi ON pi.tenant_id=t.id
  GROUP BY b.id ORDER BY fees_gbp DESC`);
 res.json({ok:true,data:result.rows.map(r=>({...r,branchName:r.name,feesPaidPence:r.fees_pence,feesGbp:Number(r.fees_gbp).toFixed(2)}))});
}));
router.get('/super-admin/branches/:branchId',requireAuth,asyncRoute(async(req,res)=>{
 superAdminOnly(req);const id=z.string().uuid().parse(req.params.branchId);
 const result=await pool.query(`SELECT b.id,b.name,b.slug,b.status,b.contact_email,b.contact_phone,b.description,
  (SELECT u.full_name FROM branch_admins ba JOIN users u ON u.id=ba.user_id WHERE ba.branch_id=b.id AND ba.status='active' ORDER BY ba.created_at LIMIT 1) AS admin_name
  FROM branches b WHERE b.id=$1`,[id]);
 if(!result.rowCount)throw new AppError({code:'BRANCH_NOT_FOUND',httpStatus:404,message:'Branch not found'});
 const r=result.rows[0];res.json({ok:true,data:{...r,contactEmail:r.contact_email,adminName:r.admin_name}});
}));
router.get('/super-admin/tenants/all',requireAuth,asyncRoute(async(req,res)=>{
 superAdminOnly(req);const result=await pool.query(`SELECT t.id,t.branch_id,t.configuration_id,t.tenant_sequence,t.capacity,t.status,
  b.name AS branch_name,c.name AS configuration_name,c.contribution_amount_pence,c.frequency,
  COUNT(tm.id) FILTER(WHERE tm.registration_status='registered')::int AS members
  FROM tenants t JOIN branches b ON b.id=t.branch_id JOIN circle_configurations c ON c.id=t.configuration_id
  LEFT JOIN tenant_members tm ON tm.tenant_id=t.id GROUP BY t.id,b.name,c.name ORDER BY t.created_at DESC LIMIT 500`);
 res.json({ok:true,data:result.rows.map(r=>({...r,branchName:r.branch_name,name:r.configuration_name,
  status:String(r.status).toUpperCase(),memberCount:r.members,configurationName:r.configuration_name}))});
}));
router.get('/super-admin/tenants/by-branch/:branchId',requireAuth,asyncRoute(async(req,res)=>{
 superAdminOnly(req);const id=z.string().uuid().parse(req.params.branchId);
 const result=await pool.query(`SELECT t.id,t.tenant_sequence,t.capacity,t.status,c.name AS configuration_name,
  COALESCE(
         (SELECT MIN(cp.period_number) FROM contribution_periods cp WHERE cp.tenant_id=t.id AND cp.status IN('open','completed')
           AND NOT EXISTS(SELECT 1 FROM payout_intents pi WHERE pi.tenant_id=t.id AND pi.collection_position=cp.period_number AND pi.status='paid')),
         (SELECT MIN(cp.period_number) FROM contribution_periods cp WHERE cp.tenant_id=t.id AND cp.status='scheduled'),
         (SELECT MAX(cp.period_number) FROM contribution_periods cp WHERE cp.tenant_id=t.id),1) AS current_cycle,
  COUNT(tm.id) FILTER(WHERE tm.registration_status='registered')::int AS members
  FROM tenants t JOIN circle_configurations c ON c.id=t.configuration_id LEFT JOIN tenant_members tm ON tm.tenant_id=t.id
  WHERE t.branch_id=$1 GROUP BY t.id,c.name ORDER BY t.created_at DESC LIMIT 100`,[id]);
 res.json({ok:true,data:{tenants:result.rows.map(r=>({...r,name:r.configuration_name,status:String(r.status).toUpperCase(),currentCycle:r.current_cycle,memberCount:r.members}))}});
}));


const legacyReceiptUpload=multer({storage:multer.memoryStorage(),limits:{fileSize:5*1024*1024,files:1},
 fileFilter:(_req,file,cb)=>{if(!['application/pdf','image/jpeg','image/png'].includes(file.mimetype))return cb(new AppError({code:'RECEIPT_TYPE_INVALID',httpStatus:400,message:'Receipt must be a PDF, JPEG or PNG'}));cb(null,true);}});
router.post('/contributions/me/receipt',requireAuth,legacyReceiptUpload.single('receipt'),asyncRoute(async(req,res)=>{
 const file=req.file;if(!file)throw new AppError({code:'RECEIPT_FILE_REQUIRED',httpStatus:400,message:'Attach a receipt file'});
 const me=await currentSaverTenant(req.auth!.userId);if(!me)throw new AppError({code:'TENANT_MEMBERSHIP_NOT_FOUND',httpStatus:404,message:'No active circle membership'});
 const period=await pool.query(`SELECT cp.id FROM contribution_periods cp WHERE cp.tenant_id=$1 AND cp.status='open' AND NOT EXISTS(SELECT 1 FROM contribution_periods prior WHERE prior.tenant_id=cp.tenant_id AND prior.period_number<cp.period_number AND NOT EXISTS(SELECT 1 FROM payout_intents pi WHERE pi.tenant_id=prior.tenant_id AND pi.collection_position=prior.period_number AND pi.status='paid')) ORDER BY cp.period_number LIMIT 1`,[me.tenant_id]);
 if(!period.rowCount)throw new AppError({code:'CONTRIBUTION_PERIOD_CLOSED',httpStatus:409,message:'There is no open contribution period'});
 const amount=Number(req.body.claimedAmount||me.contribution_amount_pence);
 if(!Number.isSafeInteger(amount)||amount!==Number(me.contribution_amount_pence))throw new AppError({code:'CONTRIBUTION_AMOUNT_MISMATCH',httpStatus:400,message:'Receipt amount must match the configured contribution'});
 const key='receipts/'+req.auth!.userId+'/'+randomUUID()+(file.mimetype==='application/pdf'?'.pdf':file.mimetype==='image/png'?'.png':'.jpg');
 await uploadObject(key,file.buffer,file.mimetype);
 try{
  const bankTransactionReference=String(req.body.bankTransactionReference||'').trim().slice(0,160)||null;
  const created=await pool.query(`INSERT INTO contributions(tenant_id,period_id,tenant_member_id,amount_pence,idempotency_key,payment_provider,bank_transaction_reference)
   VALUES($1,$2,$3,$4,$5,'manual',$6)
   ON CONFLICT(period_id,tenant_member_id) DO UPDATE SET status='pending',
    bank_transaction_reference=COALESCE(EXCLUDED.bank_transaction_reference,contributions.bank_transaction_reference),
    received_at=NULL,reconciled_at=NULL,created_at=NOW()
   WHERE contributions.status IN('pending','failed')
   RETURNING id,tenant_id,period_id,tenant_member_id,amount_pence,status`,
   [me.tenant_id,period.rows[0].id,me.member_id,amount,'legacy-receipt:'+randomUUID(),bankTransactionReference]);
  if(!created.rowCount)throw new AppError({code:'CONTRIBUTION_ALREADY_CONFIRMED',httpStatus:409,message:'This contribution has already been confirmed and cannot be resubmitted'});
  const oldReceipts=await pool.query("SELECT id,storage_key FROM receipts WHERE contribution_id=$1",[created.rows[0].id]);
  for(const oldReceipt of oldReceipts.rows)await deleteObject(oldReceipt.storage_key).catch(()=>undefined);
  await pool.query("DELETE FROM receipts WHERE contribution_id=$1",[created.rows[0].id]);
  const receipt=await pool.query("INSERT INTO receipts(contribution_id,storage_key,content_type,uploaded_by_user_id) VALUES($1,$2,$3,$4) RETURNING id,created_at",
   [created.rows[0].id,key,file.mimetype,req.auth!.userId]);
  res.status(201).json({ok:true,data:{contribution:created.rows[0],receipt:receipt.rows[0]}});
 }catch(error){await deleteObject(key).catch(()=>undefined);throw error;}
}));
router.post('/branch-admin/contributions/:contributionId/confirm',requireAuth,asyncRoute(async(req,res)=>{
 const id=z.string().uuid().parse(req.params.contributionId);
 const found=await pool.query(`SELECT c.id,c.status,c.amount_pence,c.payment_reference,c.tenant_id,c.period_id,t.branch_id,t.capacity,t.configuration_id,cp.period_number,tm.user_id,
   cc.contribution_amount_pence,cc.maintenance_fee_bps
  FROM contributions c JOIN tenants t ON t.id=c.tenant_id JOIN circle_configurations cc ON cc.id=t.configuration_id
  JOIN contribution_periods cp ON cp.id=c.period_id JOIN tenant_members tm ON tm.id=c.tenant_member_id WHERE c.id=$1`,[id]);
 const c=found.rows[0];if(!c)throw new AppError({code:'CONTRIBUTION_NOT_FOUND',httpStatus:404,message:'Contribution not found'});
 if(req.auth!.role!=='BRANCH_ADMIN')throw new AppError({code:'BRANCH_ADMIN_REQUIRED',httpStatus:403,message:'Only the Branch Admin can confirm saver contributions'});
 const a=await pool.query("SELECT 1 FROM branch_admins WHERE branch_id=$1 AND user_id=$2 AND status='active'",[c.branch_id,req.auth!.userId]);if(!a.rowCount)throw new AppError({code:'BRANCH_FORBIDDEN',httpStatus:403,message:'You cannot confirm contributions for this community'});
 if(c.status!=='pending')throw new AppError({code:'INVALID_CONTRIBUTION_TRANSITION',httpStatus:409,message:'Contribution is no longer pending'});
 const amount=z.coerce.number().int().positive().parse(req.body.amount);
 if(amount!==Number(c.amount_pence))throw new AppError({code:'CONTRIBUTION_AMOUNT_MISMATCH',httpStatus:409,message:'Confirmed amount does not match the configured contribution'});
 const bankReference=z.string().trim().min(3).max(160).optional().parse(req.body.bankTransactionReference||req.body.paymentReference||req.body.reference);
 await pool.query("UPDATE contributions SET status='reconciled',bank_transaction_reference=COALESCE($1,bank_transaction_reference),received_at=NOW(),reconciled_at=NOW() WHERE id=$2",[bankReference||null,id]);
 await pool.query(`INSERT INTO ledger_transactions(branch_id,tenant_id,transaction_type,amount_pence,reference_type,reference_id,external_reference,status)
  VALUES($1,$2,'contribution_received',$3,'contribution',$4,$5,'reconciled')`,[c.branch_id,c.tenant_id,c.amount_pence,id,bankReference||null]);
 const count=await pool.query("SELECT COUNT(*)::int AS count FROM contributions WHERE period_id=$1 AND status='reconciled'",[c.period_id]);
 if(count.rows[0].count===c.capacity){
  await pool.query("UPDATE contribution_periods SET status='completed' WHERE id=$1",[c.period_id]);
  // Next period is released only after the current payout is confirmed paid.
  const recipient=await pool.query("SELECT id FROM tenant_members WHERE tenant_id=$1 AND position=$2 AND registration_status='registered' AND onboarding_status='approved' AND verification_status='approved'",[c.tenant_id,c.period_number]);
  if(recipient.rowCount){
   const calc=calculatePayout({contributionAmountPence:BigInt(c.contribution_amount_pence),configuredCapacity:c.capacity,
    collectionPosition:c.period_number,platformFeeBps:BigInt(c.maintenance_fee_bps)});
   await pool.query(`INSERT INTO payout_intents(tenant_id,collection_position,recipient_member_id,gross_pool_pence,tvc_adjustment_pence,
    amount_after_tvc_pence,platform_fee_bps,platform_fee_pence,net_payout_pence,idempotency_key)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(idempotency_key) DO NOTHING`,
    [c.tenant_id,c.period_number,recipient.rows[0].id,calc.grossPoolPence.toString(),calc.tvcAdjustmentPence.toString(),
     calc.amountAfterTvcPence.toString(),Number(calc.platformFeeBps),calc.platformFeePence.toString(),calc.netPayoutPence.toString(),
     `payout:${c.tenant_id}:${c.period_number}`]);
  }
 }
 await pool.query(`INSERT INTO lifecycle_events(branch_id,tenant_id,actor_user_id,entity_type,entity_id,event_type,previous_state,new_state)
  VALUES($1,$2,$3,'contribution',$4,'contribution_status_changed',$5,'reconciled')`,[c.branch_id,c.tenant_id,req.auth!.userId,id,c.status]);
 res.json({ok:true,data:{id,status:'CONFIRMED'}});
}));
router.post('/branch-admin/contributions/:contributionId/reject',requireAuth,asyncRoute(async(req,res)=>{
 const id=z.string().uuid().parse(req.params.contributionId),reason=z.string().trim().min(5).max(500).parse(req.body.reason);
 const found=await pool.query("SELECT c.id,c.status,t.branch_id FROM contributions c JOIN tenants t ON t.id=c.tenant_id WHERE c.id=$1",[id]);
 const c=found.rows[0];if(!c)throw new AppError({code:'CONTRIBUTION_NOT_FOUND',httpStatus:404,message:'Contribution not found'});
 if(req.auth!.role!=='BRANCH_ADMIN')throw new AppError({code:'BRANCH_ADMIN_REQUIRED',httpStatus:403,message:'Only the Branch Admin can reject saver contributions'});
 const a=await pool.query("SELECT 1 FROM branch_admins WHERE branch_id=$1 AND user_id=$2 AND status='active'",[c.branch_id,req.auth!.userId]);if(!a.rowCount)throw new AppError({code:'BRANCH_FORBIDDEN',httpStatus:403,message:'You cannot reject contributions for this community'});
 if(c.status!=='pending')throw new AppError({code:'INVALID_CONTRIBUTION_TRANSITION',httpStatus:409,message:'Contribution is no longer pending'});
 await pool.query("UPDATE contributions SET status='failed' WHERE id=$1",[id]);
 await pool.query(`INSERT INTO lifecycle_events(branch_id,actor_user_id,entity_type,entity_id,event_type,previous_state,new_state,metadata)
  VALUES($1,$2,'contribution',$3,'contribution_status_changed',$4,'failed',$5::jsonb)`,[c.branch_id,req.auth!.userId,id,c.status,JSON.stringify({reason})]);
 res.json({ok:true,data:{id,status:'FAILED'}});
}));


router.get('/contributions/me/current',requireAuth,asyncRoute(async(req,res)=>{
 const me=await currentSaverTenant(req.auth!.userId);
 if(!me){res.json({ok:true,data:null});return;}
 const period=await pool.query(`SELECT cp.id,cp.period_number,cp.due_at
  FROM contribution_periods cp
  WHERE cp.tenant_id=$1 AND cp.status='open'
    AND NOT EXISTS(
      SELECT 1 FROM contribution_periods prior
      WHERE prior.tenant_id=cp.tenant_id AND prior.period_number<cp.period_number
        AND NOT EXISTS(
          SELECT 1 FROM payout_intents pi
          WHERE pi.tenant_id=prior.tenant_id
            AND pi.collection_position=prior.period_number
            AND pi.status='paid'
        )
    )
  ORDER BY cp.period_number LIMIT 1`,[me.tenant_id]);
 if(!period.rowCount){
  const waiting=await pool.query(`SELECT pi.collection_position,pi.status,pi.net_payout_pence,
    u.full_name AS recipient_name
   FROM payout_intents pi
   JOIN tenant_members tm ON tm.id=pi.recipient_member_id
   JOIN users u ON u.id=tm.user_id
   WHERE pi.tenant_id=$1 AND pi.status<>'paid'
   ORDER BY pi.collection_position LIMIT 1`,[me.tenant_id]);
  if(waiting.rowCount){
   const payout=waiting.rows[0];
   res.json({ok:true,data:{state:'WAITING_FOR_PAYOUT',blockedByCycle:payout.collection_position,
    payoutStatus:String(payout.status).toUpperCase(),recipientName:payout.recipient_name,
    netPayoutPence:payout.net_payout_pence}});
   return;
  }
  res.json({ok:true,data:null});return;
 }
 const result=await pool.query(`SELECT c.id,c.status,c.payment_reference,
  EXISTS(SELECT 1 FROM receipts r WHERE r.contribution_id=c.id) AS has_receipt
  FROM contributions c WHERE c.period_id=$1 AND c.tenant_member_id=$2`,[period.rows[0].id,me.member_id]);
 const row=result.rows[0]||null;
 res.json({ok:true,data:{id:row?.id||null,tenantId:me.tenant_id,periodId:period.rows[0].id,
  expectedAmountPence:me.contribution_amount_pence,reference:row?.payment_reference||(await pool.query('SELECT contribution_reference_for($1::uuid,$2::uuid,$3::uuid) AS reference',[me.tenant_id,period.rows[0].id,me.member_id])).rows[0].reference,
  deadlineAt:period.rows[0].due_at,state:row?.status==='received'||row?.status==='reconciled'?'CONFIRMED':row?.status==='failed'?'REJECTED':'PENDING',
  // A rejected contribution may retain its previous receipt for audit purposes,
  // but that receipt is no longer an active submission awaiting review.
  hasReceipt:Boolean(row?.has_receipt && row.status==='pending'),
  receiptStatus:row?.status==='failed'?'REJECTED':row?.status==='pending'&&row?.has_receipt?'PENDING':null}});
}));
router.get('/tenants/me/receipts',requireAuth,asyncRoute(async(req,res)=>{
 const result=await pool.query(`SELECT r.id,r.contribution_id,r.payout_id,r.content_type,r.storage_key,r.created_at,
  CASE WHEN r.payout_id IS NOT NULL THEN 'PAYOUT' ELSE 'CONTRIBUTION' END AS purpose,
  COALESCE(cp.period_number,pi.collection_position) AS cycle,t.tenant_sequence AS tenure,cc.name AS tenant_name,
  c.payment_reference AS contribution_reference,p.payment_reference AS payout_reference,
  u.full_name AS uploaded_by_name
  FROM receipts r
  LEFT JOIN contributions c ON c.id=r.contribution_id
  LEFT JOIN contribution_periods cp ON cp.id=c.period_id
  LEFT JOIN payouts p ON p.id=r.payout_id
  LEFT JOIN payout_intents pi ON pi.id=p.payout_intent_id
  LEFT JOIN tenants t ON t.id=COALESCE(c.tenant_id,pi.tenant_id)
  LEFT JOIN circle_configurations cc ON cc.id=t.configuration_id
  LEFT JOIN users u ON u.id=r.uploaded_by_user_id
  WHERE EXISTS(
   SELECT 1 FROM tenant_members access_tm
   WHERE access_tm.tenant_id=COALESCE(c.tenant_id,pi.tenant_id)
    AND access_tm.user_id=$1 AND access_tm.registration_status='registered'
  )
  ORDER BY r.created_at DESC`,[req.auth!.userId]);
 res.json({ok:true,data:await Promise.all(result.rows.map(async r=>({...r,
  intentReference:r.contribution_reference,payoutReference:r.payout_reference,tenantName:r.tenant_name,
  uploadedByName:r.uploaded_by_name,objectUrl:await getPresignedDownloadUrl(r.storage_key,300)})))});
}));
router.get('/saver/pool-account',requireAuth,asyncRoute(async(req,res)=>{
 const me=await currentSaverTenant(req.auth!.userId);
 if(!me){res.json({ok:true,data:null});return;}
 // The reference table stores only a masked identifier. Retrieve the full
 // transfer destination from the approved branch-level KYC record instead.
 const result=await pool.query(`SELECT bank_name,account_name,sort_code_ciphertext,account_number_ciphertext
  FROM kyc_records
  WHERE branch_id=$1 AND tenant_member_id IS NULL AND status='approved'
  ORDER BY reviewed_at DESC NULLS LAST,submitted_at DESC NULLS LAST,created_at DESC
  LIMIT 1`,[me.branch_id]);
 const row=result.rows[0];
 res.json({ok:true,data:row?{
  status:'APPROVED',
  account_holder_name:row.account_name,
  bank_name:row.bank_name,
  sort_code:decryptSensitiveField(row.sort_code_ciphertext),
  account_number:decryptSensitiveField(row.account_number_ciphertext)
 }:null});
}));


router.get('/users/admin/savers',requireAuth,asyncRoute(async(req,res)=>{
 superAdminOnly(req);
 const result=await pool.query(`SELECT u.id,u.full_name,u.phone_e164,u.email,
  b.name AS branch_name,c.name AS tenant_name,t.id AS tenant_id,tm.position,
  kr.status AS kyc_status
  FROM users u LEFT JOIN LATERAL(
   SELECT tm.tenant_id,tm.position FROM tenant_members tm WHERE tm.user_id=u.id AND tm.registration_status='registered'
   ORDER BY tm.joined_at DESC LIMIT 1) latest ON TRUE
  LEFT JOIN tenant_members tm ON tm.user_id=u.id AND tm.tenant_id=latest.tenant_id
  LEFT JOIN tenants t ON t.id=tm.tenant_id LEFT JOIN branches b ON b.id=t.branch_id
  LEFT JOIN circle_configurations c ON c.id=t.configuration_id
  LEFT JOIN LATERAL(SELECT status FROM kyc_records k WHERE k.user_id=u.id ORDER BY created_at DESC LIMIT 1) kr ON TRUE
  WHERE u.role='MEMBER' OR tm.id IS NOT NULL ORDER BY u.created_at DESC LIMIT 1000`);
 res.json({ok:true,data:result.rows.map(r=>({...r,full_name:r.full_name,phone:r.phone_e164,slot_number:r.position,
  kyc_status:!r.kyc_status?'NOT_SUBMITTED':['submitted','under_review'].includes(String(r.kyc_status).toLowerCase())?'PENDING':String(r.kyc_status).toUpperCase()}))});
}));
router.get('/users/admin/savers/:saverId',requireAuth,asyncRoute(async(req,res)=>{
 superAdminOnly(req);const id=z.string().uuid().parse(req.params.saverId);
 const result=await pool.query(`SELECT u.id,u.full_name,u.phone_e164,u.email,u.created_at,
  kr.id AS kyc_id,kr.status AS kyc_status,kr.provider,kr.provider_reference,kr.submitted_at,kr.reviewed_at,
  t.id AS tenant_id,t.tenant_sequence,t.status AS tenant_status,tm.position,
  b.name AS branch_name,c.name AS tenant_name
  FROM users u LEFT JOIN LATERAL(SELECT id,status,provider,provider_reference,submitted_at,reviewed_at
    FROM kyc_records k WHERE k.user_id=u.id ORDER BY created_at DESC LIMIT 1) kr ON TRUE
  LEFT JOIN LATERAL(SELECT * FROM tenant_members m WHERE m.user_id=u.id AND m.registration_status='registered' ORDER BY joined_at DESC LIMIT 1) tm ON TRUE
  LEFT JOIN tenants t ON t.id=tm.tenant_id LEFT JOIN branches b ON b.id=t.branch_id
  LEFT JOIN circle_configurations c ON c.id=t.configuration_id WHERE u.id=$1`,[id]);
 if(!result.rowCount)throw new AppError({code:'SAVER_NOT_FOUND',httpStatus:404,message:'Saver not found'});
 const r=result.rows[0];res.json({ok:true,data:{id:r.id,full_name:r.full_name,phone:r.phone_e164,email:r.email,created_at:r.created_at,
  kyc_id:r.kyc_id,kyc_status:r.kyc_status?String(r.kyc_status).toUpperCase():'NOT_SUBMITTED',
  kycProvider:r.provider,kycReference:r.provider_reference,kycSubmittedAt:r.submitted_at,kycReviewedAt:r.reviewed_at,
  tenant:{id:r.tenant_id,name:r.tenant_name,status:r.tenant_status?String(r.tenant_status).toUpperCase():null,position:r.position},
  branchName:r.branch_name,tenantSequence:r.tenant_sequence}});
}));
router.get('/super-admin/tenants/:tenantId',requireAuth,asyncRoute(async(req,res)=>{
 superAdminOnly(req);const id=z.string().uuid().parse(req.params.tenantId);
 const result=await pool.query(`SELECT t.*,b.name AS branch_name,c.name AS configuration_name,c.contribution_amount_pence,c.frequency,c.maintenance_fee_bps,
  (SELECT COALESCE(MAX(period_number) FILTER(WHERE status='open'),MAX(period_number),1) FROM contribution_periods WHERE tenant_id=t.id) AS current_cycle,
  (SELECT COUNT(*)::int FROM tenant_members WHERE tenant_id=t.id AND registration_status='registered') AS member_count,
  (SELECT COUNT(*)::int FROM payout_intents WHERE tenant_id=t.id AND status='paid') AS total_payouts,
  (SELECT COALESCE(SUM(net_payout_pence),0)::text FROM payout_intents WHERE tenant_id=t.id AND status='paid') AS total_payouts_pence
  FROM tenants t JOIN branches b ON b.id=t.branch_id JOIN circle_configurations c ON c.id=t.configuration_id WHERE t.id=$1`,[id]);
 if(!result.rowCount)throw new AppError({code:'TENANT_NOT_FOUND',httpStatus:404,message:'Circle group not found'});
 const r=result.rows[0];res.json({ok:true,data:{...r,status:String(r.status).toUpperCase(),currentCycle:r.current_cycle,
  memberCount:r.member_count,totalPayouts:r.total_payouts,totalPayoutsPence:r.total_payouts_pence,
  branchName:r.branch_name,configurationName:r.configuration_name,memberCapacity:r.capacity}});
}));
router.get('/super-admin/tenants/:tenantId/members',requireAuth,asyncRoute(async(req,res)=>{
 superAdminOnly(req);const id=z.string().uuid().parse(req.params.tenantId);
 const result=await pool.query(`SELECT tm.id,tm.user_id,tm.position,tm.joined_at,u.full_name,u.phone_e164,tm.onboarding_status,tm.verification_status,
  COALESCE(c.status,'pending') AS contribution_status,c.amount_pence::text AS contribution_amount_pence,cp.due_at,
  EXISTS(SELECT 1 FROM receipts rr WHERE rr.contribution_id=c.id) AS has_receipt
  FROM tenant_members tm JOIN users u ON u.id=tm.user_id
  LEFT JOIN LATERAL(SELECT c.id,c.status,c.amount_pence,c.period_id FROM contributions c
    WHERE c.tenant_member_id=tm.id AND c.tenant_id=$1 ORDER BY c.created_at DESC LIMIT 1) c ON TRUE
  LEFT JOIN contribution_periods cp ON cp.id=c.period_id
  WHERE tm.tenant_id=$1 AND tm.registration_status='registered' ORDER BY tm.position`,[id]);
 res.json({ok:true,data:{members:result.rows.map(r=>({...r,fullName:r.full_name,slotNumber:r.position,
  intentState:r.contribution_status==='received'||r.contribution_status==='reconciled'?'CONFIRMED':r.contribution_status==='failed'?'REJECTED':'PENDING',
  contributionAmountPence:r.contribution_amount_pence,hasReceipt:Boolean(r.has_receipt),intentDeadlineAt:r.due_at,joinedAt:r.joined_at}))}});
}));
router.patch('/super-admin/branches/:branchId/onboarding/approve',requireAuth,asyncRoute(async(req,res)=>{
 superAdminOnly(req);const id=z.string().uuid().parse(req.params.branchId);
 const result=await pool.query("UPDATE branches SET status='active' WHERE id=$1 RETURNING id,name,slug,status",[id]);
 if(!result.rowCount)throw new AppError({code:'BRANCH_NOT_FOUND',httpStatus:404,message:'Branch not found'});
 res.json({ok:true,data:result.rows[0]});
}));
router.patch('/super-admin/branches/:branchId/onboarding/reject',requireAuth,asyncRoute(async(req,res)=>{
 superAdminOnly(req);const id=z.string().uuid().parse(req.params.branchId);
 const reason=z.string().trim().min(5).max(500).parse(req.body.reason);
 const result=await pool.query("UPDATE branches SET status='rejected' WHERE id=$1 RETURNING id,name,slug,status",[id]);
 if(!result.rowCount)throw new AppError({code:'BRANCH_NOT_FOUND',httpStatus:404,message:'Branch not found'});
 await pool.query(`INSERT INTO lifecycle_events(branch_id,actor_user_id,entity_type,entity_id,event_type,previous_state,new_state,metadata)
  VALUES($1,$2,'branch',$1,'branch_onboarding_rejected','pending','rejected',$3::jsonb)`,[id,req.auth!.userId,JSON.stringify({reason})]);
 res.json({ok:true,data:result.rows[0]});
}));


router.get('/branch-admin/payouts/saver-details/:userId',requireAuth,asyncRoute(async(req,res)=>{
 const userId=z.string().uuid().parse(req.params.userId);
 const access=await pool.query(`SELECT t.branch_id FROM tenant_members tm JOIN tenants t ON t.id=tm.tenant_id WHERE tm.user_id=$1 ORDER BY tm.joined_at DESC LIMIT 1`,[userId]);
 if(!access.rowCount)throw new AppError({code:'SAVER_NOT_FOUND',httpStatus:404,message:'Saver not found'});
 if(req.auth!.role!=='BRANCH_ADMIN')throw new AppError({code:'BRANCH_ADMIN_REQUIRED',httpStatus:403,message:'Only the Branch Admin can access saver payout bank details'});
 const a=await pool.query("SELECT 1 FROM branch_admins WHERE branch_id=$1 AND user_id=$2 AND status='active'",[access.rows[0].branch_id,req.auth!.userId]);
 if(!a.rowCount)throw new AppError({code:'BRANCH_FORBIDDEN',httpStatus:403,message:'You cannot access this saver'});
 const result=await pool.query(`SELECT legal_name,account_name,bank_name,sort_code_ciphertext,account_number_ciphertext
  FROM kyc_records WHERE user_id=$1 AND tenant_member_id IS NOT NULL AND status='approved'
  ORDER BY reviewed_at DESC NULLS LAST,created_at DESC LIMIT 1`,[userId]);
 if(!result.rowCount)throw new AppError({code:'SAVER_BANK_DETAILS_NOT_APPROVED',httpStatus:409,message:'The saver has no Branch Admin-approved payout bank details'});
 const r=result.rows[0];res.json({ok:true,data:{legal_name:r.legal_name,account_name:r.account_name,bank_name:r.bank_name,
  sort_code:decryptSensitiveField(r.sort_code_ciphertext),account_number:decryptSensitiveField(r.account_number_ciphertext)}});
}));
router.post('/branch-admin/payouts/:intentId/receipt',requireAuth,legacyReceiptUpload.single('receipt'),asyncRoute(async(req,res)=>{
 const intentId=z.string().uuid().parse(req.params.intentId),file=req.file;
 if(!file)throw new AppError({code:'RECEIPT_FILE_REQUIRED',httpStatus:400,message:'Attach a payout receipt'});
 const found=await pool.query(`SELECT pi.id,pi.status,pi.net_payout_pence,t.branch_id,p.id AS payout_id
  FROM payout_intents pi JOIN tenants t ON t.id=pi.tenant_id LEFT JOIN payouts p ON p.payout_intent_id=pi.id WHERE pi.id=$1`,[intentId]);
 const row=found.rows[0];if(!row)throw new AppError({code:'PAYOUT_INTENT_NOT_FOUND',httpStatus:404,message:'Payout not found'});
 if(req.auth!.role!=='BRANCH_ADMIN')throw new AppError({code:'BRANCH_ADMIN_REQUIRED',httpStatus:403,message:'Only the Branch Admin can upload saver payout receipts'});
 const a=await pool.query("SELECT 1 FROM branch_admins WHERE branch_id=$1 AND user_id=$2 AND status='active'",[row.branch_id,req.auth!.userId]);
 if(!a.rowCount)throw new AppError({code:'BRANCH_FORBIDDEN',httpStatus:403,message:'You cannot upload a payout receipt for this branch'});
 if(row.status!=='approved'||!row.payout_id)throw new AppError({code:'PAYOUT_NOT_APPROVED',httpStatus:409,message:'Approve the payout before uploading its payment receipt'});
 const fee=await pool.query("SELECT status FROM platform_maintenance_fee_payments WHERE payout_intent_id=$1",[intentId]);
 const feeAmount=await pool.query("SELECT platform_fee_pence FROM payout_intents WHERE id=$1",[intentId]);
 if(BigInt(feeAmount.rows[0]?.platform_fee_pence||0)>0n&&(!fee.rowCount||fee.rows[0].status!=='approved'))
  throw new AppError({code:'PLATFORM_FEE_NOT_APPROVED',httpStatus:409,message:'Super Admin must approve the platform maintenance-fee payment before the saver can be paid'});
 const claimed=Number(req.body.claimedAmount);if(!Number.isSafeInteger(claimed)||claimed!==Number(row.net_payout_pence))throw new AppError({code:'PAYOUT_AMOUNT_MISMATCH',httpStatus:400,message:'Receipt amount must match the calculated net payout'});
 const key='receipts/'+req.auth!.userId+'/'+randomUUID()+(file.mimetype==='application/pdf'?'.pdf':file.mimetype==='image/png'?'.png':'.jpg');
 await uploadObject(key,file.buffer,file.mimetype);
 const receipt=await pool.query("INSERT INTO receipts(payout_id,storage_key,content_type,uploaded_by_user_id) VALUES($1,$2,$3,$4) RETURNING id,created_at",[row.payout_id,key,file.mimetype,req.auth!.userId]);
 res.status(201).json({ok:true,data:receipt.rows[0]});
}));
router.post('/branch-admin/payouts/:intentId/confirm',requireAuth,asyncRoute(async(req,res)=>{
 const id=z.string().uuid().parse(req.params.intentId);
 const found=await pool.query(`SELECT pi.*,t.branch_id,t.capacity,t.status AS tenant_status,p.id AS payout_id FROM payout_intents pi JOIN tenants t ON t.id=pi.tenant_id
  LEFT JOIN payouts p ON p.payout_intent_id=pi.id WHERE pi.id=$1`,[id]);
 const row=found.rows[0];if(!row)throw new AppError({code:'PAYOUT_INTENT_NOT_FOUND',httpStatus:404,message:'Payout not found'});
 if(req.auth!.role!=='SUPER_ADMIN'){const a=await pool.query("SELECT 1 FROM branch_admins WHERE branch_id=$1 AND user_id=$2 AND status='active'",[row.branch_id,req.auth!.userId]);if(!a.rowCount)throw new AppError({code:'BRANCH_FORBIDDEN',httpStatus:403,message:'You cannot confirm this payout'});}
 if(req.auth!.role!=='BRANCH_ADMIN')throw new AppError({code:'BRANCH_ADMIN_REQUIRED',httpStatus:403,message:'Only the Branch Admin can confirm saver payouts'});
 if(row.status!=='approved'||!row.payout_id)throw new AppError({code:'PAYOUT_NOT_APPROVED',httpStatus:409,message:'Payout must be approved before confirmation'});
 const fee=await pool.query("SELECT status FROM platform_maintenance_fee_payments WHERE payout_intent_id=$1",[id]);
 if(BigInt(row.platform_fee_pence)>0n&&(!fee.rowCount||fee.rows[0].status!=='approved'))throw new AppError({code:'PLATFORM_FEE_NOT_APPROVED',httpStatus:409,message:'Super Admin must approve the platform maintenance-fee payment before the saver payout can be confirmed'});
 const receipt=await pool.query("SELECT id FROM receipts WHERE payout_id=$1 ORDER BY created_at DESC LIMIT 1",[row.payout_id]);
 if(!receipt.rowCount)throw new AppError({code:'PAYOUT_RECEIPT_REQUIRED',httpStatus:409,message:'Upload proof of payment before confirming this payout'});
 const reference='PAYOUT-RECEIPT-'+receipt.rows[0].id;
 await pool.query("UPDATE payout_intents SET status='paid' WHERE id=$1",[id]);
 await pool.query("UPDATE payouts SET status='paid',payment_provider='manual',payment_reference=$1,paid_at=NOW() WHERE payout_intent_id=$2",[reference,id]);
 // Open the next scheduled period only after this payout status is paid.
 await pool.query("UPDATE contribution_periods SET status='open' WHERE tenant_id=$1 AND period_number=$2 AND status='scheduled' AND EXISTS (SELECT 1 FROM payout_intents WHERE tenant_id=$1 AND collection_position=$3 AND status='paid')",[row.tenant_id,Number(row.collection_position)+1,row.collection_position]);
 await pool.query(`INSERT INTO ledger_transactions(branch_id,tenant_id,transaction_type,amount_pence,reference_type,reference_id,external_reference,status)
  VALUES($1,$2,'payout_paid',$3,'payout_intent',$4,$5,'recorded')`,[row.branch_id,row.tenant_id,-BigInt(row.net_payout_pence),id,reference]);

 await pool.query(`INSERT INTO notifications(user_id,tenant_id,channel,notification_type,payload,status,sent_at)
  SELECT user_id,$1,'in_app','payout.paid',$2::jsonb,'sent',NOW() FROM tenant_members WHERE id=$3`,
  [row.tenant_id,JSON.stringify({payoutIntentId:id,netPayoutPence:row.net_payout_pence,paymentReference:reference}),row.recipient_member_id]);
 await pool.query(`INSERT INTO lifecycle_events(branch_id,tenant_id,actor_user_id,entity_type,entity_id,event_type,previous_state,new_state,metadata)
  VALUES($1,$2,$3,'payout_intent',$4,'payout_status_changed',$5,'paid',$6::jsonb)`,
  [row.branch_id,row.tenant_id,req.auth!.userId,id,row.status,JSON.stringify({receiptId:receipt.rows[0].id})]);
 const paidCount=await pool.query("SELECT COUNT(*)::int AS count FROM payout_intents WHERE tenant_id=$1 AND status='paid'",[row.tenant_id]);
 if(paidCount.rows[0].count===row.capacity){
  await pool.query("UPDATE tenants SET status='renewal_voting' WHERE id=$1",[row.tenant_id]);
  await pool.query(`INSERT INTO notifications(user_id,tenant_id,channel,notification_type,payload,status,sent_at)
   SELECT user_id,$1,'in_app','tenant.renewal_vote_requested',$2::jsonb,'sent',NOW()
   FROM tenant_members WHERE tenant_id=$1 AND registration_status='registered'`,
   [row.tenant_id,JSON.stringify({tenantId:row.tenant_id,voteOptions:['continue','end']})]);
  await pool.query(`INSERT INTO lifecycle_events(branch_id,tenant_id,actor_user_id,entity_type,entity_id,event_type,previous_state,new_state)
   VALUES($1,$2,$3,'tenant',$2,'renewal_voting_opened','completed','renewal_voting')`,
   [row.branch_id,row.tenant_id,req.auth!.userId]);
 }
 res.json({ok:true,data:{id,status:'PAID',paymentReference:reference}});
}));
router.post('/branch-admin/payouts/:intentId/fail',requireAuth,asyncRoute(async(req,res)=>{
 const id=z.string().uuid().parse(req.params.intentId),reason=z.string().trim().min(5).max(500).parse(req.body.reason);
 const found=await pool.query("SELECT pi.status,t.branch_id,pi.tenant_id FROM payout_intents pi JOIN tenants t ON t.id=pi.tenant_id WHERE pi.id=$1",[id]);
 const row=found.rows[0];if(!row)throw new AppError({code:'PAYOUT_INTENT_NOT_FOUND',httpStatus:404,message:'Payout not found'});
 if(req.auth!.role!=='BRANCH_ADMIN')throw new AppError({code:'BRANCH_ADMIN_REQUIRED',httpStatus:403,message:'Only the Branch Admin can manage saver payouts'});
 const a=await pool.query("SELECT 1 FROM branch_admins WHERE branch_id=$1 AND user_id=$2 AND status='active'",[row.branch_id,req.auth!.userId]);if(!a.rowCount)throw new AppError({code:'BRANCH_FORBIDDEN',httpStatus:403,message:'You cannot fail this payout'});
 if(!['pending','approved'].includes(row.status))throw new AppError({code:'INVALID_PAYOUT_TRANSITION',httpStatus:409,message:'Payout cannot be marked failed from its current state'});
 await pool.query("UPDATE payout_intents SET status='failed' WHERE id=$1",[id]);
 await pool.query("UPDATE payouts SET status='failed',failure_reason=$1 WHERE payout_intent_id=$2",[reason,id]);
 await pool.query(`INSERT INTO lifecycle_events(branch_id,tenant_id,actor_user_id,entity_type,entity_id,event_type,previous_state,new_state,metadata)
  VALUES($1,$2,$3,'payout_intent',$4,'payout_status_changed',$5,'failed',$6::jsonb)`,
  [row.branch_id,row.tenant_id,req.auth!.userId,id,row.status,JSON.stringify({reason})]);
 res.json({ok:true,data:{id,status:'FAILED'}});
}));
router.post('/branch-admin/payouts/:intentId/retry',requireAuth,asyncRoute(async(req,res)=>{
 const id=z.string().uuid().parse(req.params.intentId);
 const found=await pool.query("SELECT pi.status,t.branch_id,pi.tenant_id FROM payout_intents pi JOIN tenants t ON t.id=pi.tenant_id WHERE pi.id=$1",[id]);
 const row=found.rows[0];if(!row)throw new AppError({code:'PAYOUT_INTENT_NOT_FOUND',httpStatus:404,message:'Payout not found'});
 if(req.auth!.role!=='BRANCH_ADMIN')throw new AppError({code:'BRANCH_ADMIN_REQUIRED',httpStatus:403,message:'Only the Branch Admin can manage saver payouts'});
 const a=await pool.query("SELECT 1 FROM branch_admins WHERE branch_id=$1 AND user_id=$2 AND status='active'",[row.branch_id,req.auth!.userId]);if(!a.rowCount)throw new AppError({code:'BRANCH_FORBIDDEN',httpStatus:403,message:'You cannot retry this payout'});
 if(row.status!=='failed')throw new AppError({code:'INVALID_PAYOUT_TRANSITION',httpStatus:409,message:'Only failed payouts can be retried'});
 const payout=await pool.query("SELECT id FROM payouts WHERE payout_intent_id=$1",[id]);
 if(payout.rowCount){
  const receipts=await pool.query("SELECT id,storage_key FROM receipts WHERE payout_id=$1",[payout.rows[0].id]);
  for(const receipt of receipts.rows)await deleteObject(receipt.storage_key).catch(()=>undefined);
  await pool.query("DELETE FROM receipts WHERE payout_id=$1",[payout.rows[0].id]);
 }
 await pool.query("UPDATE payout_intents SET status='approved' WHERE id=$1",[id]);
 await pool.query("UPDATE payouts SET status='pending',failure_reason=NULL,payment_reference=NULL,paid_at=NULL WHERE payout_intent_id=$1",[id]);
 res.json({ok:true,data:{id,status:'APPROVED'}});
}));


router.get('/branch-admin/branches/:branchId/content',requireAuth,asyncRoute(async(req,res)=>{
 const id=z.string().uuid().parse(req.params.branchId);
 if(req.auth!.role!=='SUPER_ADMIN'){const a=await pool.query("SELECT 1 FROM branch_admins WHERE branch_id=$1 AND user_id=$2 AND status='active'",[id,req.auth!.userId]);if(!a.rowCount)throw new AppError({code:'BRANCH_FORBIDDEN',httpStatus:403,message:'You cannot view this branch content'});}
 const result=await pool.query("SELECT about_text,terms_text,privacy_text,updated_at FROM branch_public_content WHERE branch_id=$1",[id]);
 const row=result.rows[0]||{about_text:'',terms_text:'',privacy_text:''};
 res.json({ok:true,data:{aboutText:row.about_text,branchTerms:row.terms_text,branchPrivacy:row.privacy_text,updatedAt:row.updated_at||null}});
}));
router.patch('/branch-admin/branches/:branchId/content',requireAuth,asyncRoute(async(req,res)=>{
 const id=z.string().uuid().parse(req.params.branchId);
 if(req.auth!.role!=='SUPER_ADMIN'){const a=await pool.query("SELECT 1 FROM branch_admins WHERE branch_id=$1 AND user_id=$2 AND status='active'",[id,req.auth!.userId]);if(!a.rowCount)throw new AppError({code:'BRANCH_FORBIDDEN',httpStatus:403,message:'You cannot update this branch content'});}
 const input=z.object({aboutText:z.string().max(5000).nullable().optional(),branchTerms:z.string().max(10000).nullable().optional(),branchPrivacy:z.string().max(10000).nullable().optional()}).strict().parse(req.body);
 const result=await pool.query(`INSERT INTO branch_public_content(branch_id,about_text,terms_text,privacy_text,updated_by_user_id)
  VALUES($1,$2,$3,$4,$5) ON CONFLICT(branch_id) DO UPDATE SET
   about_text=EXCLUDED.about_text,terms_text=EXCLUDED.terms_text,privacy_text=EXCLUDED.privacy_text,
   updated_by_user_id=EXCLUDED.updated_by_user_id,updated_at=NOW()
  RETURNING about_text,terms_text,privacy_text,updated_at`,
  [id,input.aboutText??'',input.branchTerms??'',input.branchPrivacy??'',req.auth!.userId]);
 const row=result.rows[0];res.json({ok:true,data:{aboutText:row.about_text,branchTerms:row.terms_text,branchPrivacy:row.privacy_text,updatedAt:row.updated_at}});
}));



router.get('/super-admin/payouts/fees',requireAuth,asyncRoute(async(req,res)=>{
 superAdminOnly(req);
 const state=String(req.query.state||'PENDING').toUpperCase();
 const result=await pool.query(`SELECT f.id AS fee_payment_id,f.payout_intent_id AS id,f.status AS fee_status,
  f.amount_pence,f.transfer_reference,f.sender_name,f.created_at,f.reviewed_at,f.rejection_reason,
  f.storage_key,pi.tenant_id,pi.collection_position,pi.platform_fee_bps,pi.net_payout_pence,
  pi.status AS payout_status,t.branch_id,t.tenant_sequence,b.name AS branch_name,c.name AS configuration_name,u.full_name AS admin_name
  FROM platform_maintenance_fee_payments f JOIN payout_intents pi ON pi.id=f.payout_intent_id
  JOIN tenants t ON t.id=pi.tenant_id JOIN branches b ON b.id=t.branch_id JOIN circle_configurations c ON c.id=t.configuration_id
  LEFT JOIN LATERAL(SELECT ba.user_id FROM branch_admins ba WHERE ba.branch_id=b.id AND ba.status='active' ORDER BY ba.created_at LIMIT 1) ba ON TRUE
  LEFT JOIN users u ON u.id=ba.user_id
  WHERE ($1='ALL' OR ($1='PENDING' AND f.status='pending') OR ($1='CONFIRMED' AND f.status='approved') OR ($1='REJECTED' AND f.status='rejected'))
  ORDER BY f.created_at DESC LIMIT 500`,[state]);
 const intents=await Promise.all(result.rows.map(async r=>({...r,branchName:r.branch_name,adminName:r.admin_name,tenantName:r.configuration_name,
  cycle:r.collection_position,tenure:r.tenant_sequence,reference:r.payout_intent_id,feeReference:r.transfer_reference,
  feeAmountPence:r.amount_pence,amountGbp:(Number(r.amount_pence)/100).toFixed(2),state:String(r.fee_status).toUpperCase(),
  receiptUrl:await getPresignedDownloadUrl(r.storage_key,300)})));
 res.json({ok:true,data:{intents,total:intents.length}});
}));
router.get('/super-admin/branch-pool-account/pending',requireAuth,asyncRoute(async(req,res)=>{
 superAdminOnly(req);
 const result=await pool.query(`SELECT kr.id AS kyc_id,kr.branch_id,kr.user_id,b.name AS branch_name,u.full_name AS admin_name,
  kr.legal_name,kr.account_name,kr.bank_name,kr.sort_code_ciphertext,kr.account_number_ciphertext,kr.selfie_storage_key,
  kr.status,kr.submitted_at,kr.created_at,kr.reviewed_at
  FROM kyc_records kr JOIN branches b ON b.id=kr.branch_id JOIN users u ON u.id=kr.user_id
  WHERE kr.branch_id IS NOT NULL AND kr.tenant_member_id IS NULL ORDER BY kr.submitted_at DESC NULLS LAST LIMIT 500`);
 const rows=await Promise.all(result.rows.map(async r=>({...r,kyc_status:r.status==='submitted'||r.status==='under_review'?'PENDING':String(r.status).toUpperCase(),
  account_holder_name:r.account_name,bank_name:r.bank_name,created_at:r.submitted_at||r.created_at,
  selfie_url:r.selfie_storage_key?await getPresignedDownloadUrl(r.selfie_storage_key,300):null,
  sort_code:r.sort_code_ciphertext?decryptSensitiveField(r.sort_code_ciphertext):null,
  account_number:r.account_number_ciphertext?decryptSensitiveField(r.account_number_ciphertext):null})));
 res.json({ok:true,data:rows});
}));
router.post('/super-admin/branch-pool-account/:branchId/approve',requireAuth,asyncRoute(async(req,res)=>{
 superAdminOnly(req);const id=z.string().uuid().parse(req.params.branchId);
 const result=await pool.query(`UPDATE kyc_records SET status='approved',reviewed_at=NOW(),reviewed_by_user_id=$1
  WHERE branch_id=$2 AND tenant_member_id IS NULL AND status IN('submitted','under_review')
  RETURNING id,status,bank_name,account_name,account_number_ciphertext`,[req.auth!.userId,id]);
 if(!result.rowCount)throw new AppError({code:'BRANCH_KYC_NOT_FOUND',httpStatus:404,message:'No pending Branch Admin KYC submission was found'});
 const approved=result.rows[0];
 const accountNumber=decryptSensitiveField(approved.account_number_ciphertext);
 await pool.query("UPDATE pool_account_references SET status='inactive' WHERE branch_id=$1 AND status='active'",[id]);
 await pool.query(`INSERT INTO pool_account_references(branch_id,provider,external_account_reference,account_name,masked_account_identifier,status)
  VALUES($1,$2,$3,$4,$5,'active')
  ON CONFLICT(branch_id,provider,external_account_reference) DO UPDATE SET
   account_name=EXCLUDED.account_name,masked_account_identifier=EXCLUDED.masked_account_identifier,status='active'`,
  [id,approved.bank_name,'manual:'+approved.id,approved.account_name,'••••'+accountNumber.slice(-4)]);
 await pool.query(`INSERT INTO lifecycle_events(branch_id,actor_user_id,entity_type,entity_id,event_type,previous_state,new_state)
  VALUES($1,$2,'branch_kyc',$3,'branch_kyc_approved','submitted','approved')`,[id,req.auth!.userId,approved.id]);
 res.json({ok:true,data:{branchId:id,kyc:result.rows[0]}});
}));
router.post('/super-admin/branch-pool-account/:branchId/reject',requireAuth,asyncRoute(async(req,res)=>{
 superAdminOnly(req);const id=z.string().uuid().parse(req.params.branchId);
 const reason=z.string().trim().min(5).max(500).parse(req.body.reason);
 const result=await pool.query(`UPDATE kyc_records SET status='rejected',reviewed_at=NOW(),reviewed_by_user_id=$1
  WHERE branch_id=$2 AND tenant_member_id IS NULL AND status IN('submitted','under_review') RETURNING id,status`,[req.auth!.userId,id]);
 if(!result.rowCount)throw new AppError({code:'BRANCH_KYC_NOT_FOUND',httpStatus:404,message:'No pending Branch Admin KYC submission was found'});
 await pool.query(`INSERT INTO lifecycle_events(branch_id,actor_user_id,entity_type,entity_id,event_type,previous_state,new_state,metadata)
  VALUES($1,$2,'branch_kyc',$3,'branch_kyc_rejected','submitted','rejected',$4::jsonb)`,
  [id,req.auth!.userId,result.rows[0].id,JSON.stringify({reason})]);
 res.json({ok:true,data:{branchId:id,kyc:result.rows[0]}});
}));


async function reminderRecipients(tenantId:string,branchId:string){
 return pool.query(`SELECT tm.user_id,u.full_name,u.phone_e164,cp.period_number
  FROM tenants t JOIN tenant_members tm ON tm.tenant_id=t.id AND tm.registration_status='registered'
  JOIN users u ON u.id=tm.user_id
  JOIN contribution_periods cp ON cp.tenant_id=t.id AND cp.status='open'
  LEFT JOIN contributions c ON c.period_id=cp.id AND c.tenant_member_id=tm.id
  WHERE t.id=$1 AND t.branch_id=$2 AND t.status='active'
   AND (c.id IS NULL OR c.status NOT IN('received','reconciled'))
   AND tm.onboarding_status='approved' AND tm.verification_status='approved'
  ORDER BY tm.position`,[tenantId,branchId]);
}
router.get('/branch-admin/contributions/tenants/:tenantId/reminder-preview',requireAuth,asyncRoute(async(req,res)=>{
 const tenantId=z.string().uuid().parse(req.params.tenantId);
 const tenant=await pool.query("SELECT branch_id,status FROM tenants WHERE id=$1",[tenantId]);
 if(!tenant.rowCount)throw new AppError({code:'TENANT_NOT_FOUND',httpStatus:404,message:'Circle group not found'});
 const branchId=tenant.rows[0].branch_id;
 if(req.auth!.role!=='SUPER_ADMIN'){const a=await pool.query("SELECT 1 FROM branch_admins WHERE branch_id=$1 AND user_id=$2 AND status='active'",[branchId,req.auth!.userId]);if(!a.rowCount)throw new AppError({code:'BRANCH_FORBIDDEN',httpStatus:403,message:'You cannot send reminders for this circle'});}
 const result=await reminderRecipients(tenantId,branchId);
 const recipientCount=result.rowCount??result.rows.length;
 const reason=tenant.rows[0].status!=='active'?'TENANT_NOT_ACTIVE':recipientCount===0?'NO_OUTSTANDING_MEMBERS':null;
 res.json({ok:true,data:{tenantId,recipientCount,eligibleCount:recipientCount,canSend:recipientCount>0,reason,
  recipients:result.rows.map(r=>({userId:r.user_id,name:r.full_name,phone:r.phone_e164,periodNumber:r.period_number}))}});
}));
router.post('/branch-admin/contributions/tenants/:tenantId/remind',requireAuth,asyncRoute(async(req,res)=>{
 const tenantId=z.string().uuid().parse(req.params.tenantId);
 const tenant=await pool.query("SELECT branch_id FROM tenants WHERE id=$1",[tenantId]);
 if(!tenant.rowCount)throw new AppError({code:'TENANT_NOT_FOUND',httpStatus:404,message:'Circle group not found'});
 const branchId=tenant.rows[0].branch_id;
 if(req.auth!.role!=='SUPER_ADMIN'){const a=await pool.query("SELECT 1 FROM branch_admins WHERE branch_id=$1 AND user_id=$2 AND status='active'",[branchId,req.auth!.userId]);if(!a.rowCount)throw new AppError({code:'BRANCH_FORBIDDEN',httpStatus:403,message:'You cannot send reminders for this circle'});}
 const result=await reminderRecipients(tenantId,branchId);
 let smsSent=0,smsFailed=0;
 for(const recipient of result.rows){
  const message='Reminder: your circle contribution for period '+recipient.period_number+' is outstanding. Please submit your payment and receipt.';
  const sent=await sendSms(recipient.phone_e164,message);
  if(sent.ok)smsSent++;else smsFailed++;
  await pool.query(`INSERT INTO notifications(user_id,tenant_id,channel,notification_type,payload,status,sent_at)
   VALUES($1,$2,'in_app','contribution.reminder',$3::jsonb,'sent',NOW())`,
   [recipient.user_id,tenantId,JSON.stringify({periodNumber:recipient.period_number,message})]);
 }
 res.json({ok:true,data:{sent:result.rowCount,smsSent,smsFailed}});
}));
router.get('/branch-admin/payouts/maintenance-account',requireAuth,asyncRoute(async(req,res)=>{
 if(req.auth!.role!=='BRANCH_ADMIN')throw new AppError({code:'BRANCH_ADMIN_REQUIRED',httpStatus:403,message:'Branch Admin access required'});
 await branchForUser(req);
 const result=await pool.query(`SELECT bank_name,account_name,sort_code_ciphertext,account_number_ciphertext
  FROM platform_maintenance_account WHERE id=1`);
 if(!result.rowCount){res.json({ok:true,data:null});return;}
 const r=result.rows[0];res.json({ok:true,data:{bank_name:r.bank_name,account_holder_name:r.account_name,
  sort_code:decryptSensitiveField(r.sort_code_ciphertext),account_number:decryptSensitiveField(r.account_number_ciphertext)}});
}));
router.get('/super-admin/maintenance-account',requireAuth,asyncRoute(async(req,res)=>{
 superAdminOnly(req);
 const result=await pool.query(`SELECT bank_name,account_name,sort_code_ciphertext,account_number_ciphertext FROM platform_maintenance_account WHERE id=1`);
 if(!result.rowCount){res.json({ok:true,data:null});return;}
 const r=result.rows[0];res.json({ok:true,data:{bank_name:r.bank_name,account_holder_name:r.account_name,
  sort_code:decryptSensitiveField(r.sort_code_ciphertext),account_number:decryptSensitiveField(r.account_number_ciphertext)}});
}));
router.put('/super-admin/maintenance-account',requireAuth,asyncRoute(async(req,res)=>{
 superAdminOnly(req);
 const input=z.object({accountHolderName:z.string().trim().min(2).max(160),bankName:z.string().trim().min(2).max(80),
  sortCode:z.string().regex(/^\d{6}$/),accountNumber:z.string().regex(/^\d{8}$/)}).strict().parse(req.body);
 const result=await pool.query(`INSERT INTO platform_maintenance_account(id,bank_name,account_name,sort_code_ciphertext,account_number_ciphertext,updated_by_user_id)
  VALUES(1,$1,$2,$3,$4,$5) ON CONFLICT(id) DO UPDATE SET bank_name=EXCLUDED.bank_name,account_name=EXCLUDED.account_name,
  sort_code_ciphertext=EXCLUDED.sort_code_ciphertext,account_number_ciphertext=EXCLUDED.account_number_ciphertext,
  updated_by_user_id=EXCLUDED.updated_by_user_id,updated_at=NOW() RETURNING id`,
  [input.bankName,input.accountHolderName,encryptSensitiveField(input.sortCode),encryptSensitiveField(input.accountNumber),req.auth!.userId]);
 res.json({ok:true,data:{saved:Boolean(result.rowCount)}});
}));
router.post('/branch-admin/payouts/fees/:feeId/receipt',requireAuth,legacyReceiptUpload.single('receipt'),asyncRoute(async(req,res)=>{
 if(req.auth!.role!=='BRANCH_ADMIN')throw new AppError({code:'BRANCH_ADMIN_REQUIRED',httpStatus:403,message:'Only the Branch Admin can submit platform fee payment evidence'});
 const id=z.string().uuid().parse(req.params.feeId),file=req.file;
 if(!file)throw new AppError({code:'RECEIPT_FILE_REQUIRED',httpStatus:400,message:'Attach the platform fee transfer receipt'});
 const sender=z.string().trim().min(2).max(200).parse(req.body.claimedSenderName);
 const transferReference=z.string().trim().min(3).max(160).parse(req.body.claimedReference);
 const found=await pool.query(`SELECT pi.id,pi.status,pi.platform_fee_pence,t.branch_id
  FROM payout_intents pi JOIN tenants t ON t.id=pi.tenant_id WHERE pi.id=$1 FOR UPDATE`,[id]);
 const row=found.rows[0];if(!row)throw new AppError({code:'PAYOUT_INTENT_NOT_FOUND',httpStatus:404,message:'Payout intent not found'});
 const access=await pool.query("SELECT 1 FROM branch_admins WHERE branch_id=$1 AND user_id=$2 AND status='active'",[row.branch_id,req.auth!.userId]);
 if(!access.rowCount)throw new AppError({code:'BRANCH_FORBIDDEN',httpStatus:403,message:'You cannot submit a fee payment for this branch'});
 if(!['pending','approved'].includes(row.status))throw new AppError({code:'INVALID_PAYOUT_STATE',httpStatus:409,message:'Fee payment can only be submitted for a pending or approved payout'});
 const amount=Number(req.body.claimedAmount);
 if(!Number.isSafeInteger(amount)||amount!==Number(row.platform_fee_pence)||amount<=0)throw new AppError({code:'PLATFORM_FEE_AMOUNT_MISMATCH',httpStatus:400,message:'Transfer amount must exactly match the calculated platform maintenance fee'});
 const existing=await pool.query("SELECT status,storage_key FROM platform_maintenance_fee_payments WHERE payout_intent_id=$1",[id]);
 if(existing.rowCount&&existing.rows[0].status==='approved')throw new AppError({code:'PLATFORM_FEE_ALREADY_APPROVED',httpStatus:409,message:'This platform fee payment is already approved'});
 const key='receipts/platform-fees/'+req.auth!.userId+'/'+randomUUID()+(file.mimetype==='application/pdf'?'.pdf':file.mimetype==='image/png'?'.png':'.jpg');
 await uploadObject(key,file.buffer,file.mimetype);
 try{
  const saved=await pool.query(`INSERT INTO platform_maintenance_fee_payments
   (payout_intent_id,branch_id,amount_pence,transfer_reference,sender_name,storage_key,content_type,submitted_by_user_id,status,reviewed_by_user_id,reviewed_at,rejection_reason)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,'pending',NULL,NULL,NULL)
   ON CONFLICT(payout_intent_id) DO UPDATE SET amount_pence=EXCLUDED.amount_pence,transfer_reference=EXCLUDED.transfer_reference,
    sender_name=EXCLUDED.sender_name,storage_key=EXCLUDED.storage_key,content_type=EXCLUDED.content_type,
    submitted_by_user_id=EXCLUDED.submitted_by_user_id,status='pending',reviewed_by_user_id=NULL,reviewed_at=NULL,
    rejection_reason=NULL,updated_at=NOW()
   RETURNING id,status,created_at`,
   [id,row.branch_id,amount,transferReference,sender,key,file.mimetype,req.auth!.userId]);
  if(existing.rowCount&&existing.rows[0].storage_key!==key)await deleteObject(existing.rows[0].storage_key).catch(()=>undefined);
  await pool.query(`INSERT INTO lifecycle_events(branch_id,actor_user_id,entity_type,entity_id,event_type,new_state,metadata)
   VALUES($1,$2,'platform_fee_payment',$3,'platform_fee_payment_submitted','pending',$4::jsonb)`,
   [row.branch_id,req.auth!.userId,saved.rows[0].id,JSON.stringify({payoutIntentId:id,amountPence:amount,transferReference})]);
  const admins=await pool.query("SELECT user_id FROM users WHERE role='SUPER_ADMIN'");
  for(const admin of admins.rows)await pool.query(`INSERT INTO notifications(user_id,channel,notification_type,payload,status,sent_at)
   VALUES($1,'in_app','platform_fee.payment_submitted',$2::jsonb,'sent',NOW())`,
   [admin.user_id,JSON.stringify({feePaymentId:saved.rows[0].id,payoutIntentId:id,amountPence:amount})]);
  res.status(201).json({ok:true,data:saved.rows[0]});
 }catch(error){await deleteObject(key).catch(()=>undefined);throw error;}
}));
router.get('/super-admin/payouts/fees',requireAuth,asyncRoute(async(req,res)=>{
 superAdminOnly(req);
 const state=String(req.query.state||'PENDING').toUpperCase();
 const result=await pool.query(`SELECT f.id AS fee_payment_id,f.payout_intent_id AS id,f.status AS fee_status,
  f.amount_pence,f.transfer_reference,f.sender_name,f.created_at,f.reviewed_at,f.rejection_reason,
  f.storage_key,pi.tenant_id,pi.collection_position,pi.platform_fee_bps,pi.net_payout_pence,
  pi.status AS payout_status,t.branch_id,t.tenant_sequence,b.name AS branch_name,c.name AS configuration_name,u.full_name AS admin_name
  FROM platform_maintenance_fee_payments f JOIN payout_intents pi ON pi.id=f.payout_intent_id
  JOIN tenants t ON t.id=pi.tenant_id JOIN branches b ON b.id=t.branch_id JOIN circle_configurations c ON c.id=t.configuration_id
  LEFT JOIN LATERAL(SELECT ba.user_id FROM branch_admins ba WHERE ba.branch_id=b.id AND ba.status='active' ORDER BY ba.created_at LIMIT 1) ba ON TRUE
  LEFT JOIN users u ON u.id=ba.user_id
  WHERE ($1='ALL' OR ($1='PENDING' AND f.status='pending') OR ($1='CONFIRMED' AND f.status='approved') OR ($1='REJECTED' AND f.status='rejected'))
  ORDER BY f.created_at DESC LIMIT 500`,[state]);
 const intents=await Promise.all(result.rows.map(async r=>({...r,branchName:r.branch_name,adminName:r.admin_name,tenantName:r.configuration_name,
  cycle:r.collection_position,tenure:r.tenant_sequence,reference:r.payout_intent_id,feeReference:r.transfer_reference,
  feeAmountPence:r.amount_pence,amountGbp:(Number(r.amount_pence)/100).toFixed(2),state:String(r.fee_status).toUpperCase(),
  receiptUrl:await getPresignedDownloadUrl(r.storage_key,300)})));
 res.json({ok:true,data:{intents,total:intents.length}});
}));
router.post('/super-admin/payouts/fees/:feeId/confirm',requireAuth,asyncRoute(async(req,res)=>{
 superAdminOnly(req);const id=z.string().uuid().parse(req.params.feeId);
 const client=await pool.connect();
 try{
  await client.query('BEGIN');
  const found=await client.query(`SELECT f.*,pi.tenant_id,pi.platform_fee_pence,pi.status AS payout_status,t.branch_id
   FROM platform_maintenance_fee_payments f JOIN payout_intents pi ON pi.id=f.payout_intent_id
   JOIN tenants t ON t.id=pi.tenant_id
   WHERE f.payout_intent_id=$1 FOR UPDATE OF f,pi`,[id]);
  const row=found.rows[0];if(!row)throw new AppError({code:'FEE_PAYMENT_NOT_FOUND',httpStatus:404,message:'No fee payment evidence found for this payout'});
  if(row.status!=='pending')throw new AppError({code:'FEE_PAYMENT_ALREADY_REVIEWED',httpStatus:409,message:'This fee payment has already been reviewed'});
  if(Number(row.amount_pence)!==Number(row.platform_fee_pence))throw new AppError({code:'PLATFORM_FEE_AMOUNT_MISMATCH',httpStatus:409,message:'Submitted payment does not match the configured fee'});
  await client.query("UPDATE platform_maintenance_fee_payments SET status='approved',reviewed_by_user_id=$1,reviewed_at=NOW(),updated_at=NOW() WHERE id=$2",[req.auth!.userId,row.id]);
  await client.query(`INSERT INTO ledger_transactions(branch_id,tenant_id,transaction_type,amount_pence,reference_type,reference_id,external_reference,status)
   VALUES($1,$2,'platform_fee_paid',$3,'platform_fee_payment',$4,$5,'recorded')`,
   [row.branch_id,row.tenant_id,row.amount_pence,row.id,row.transfer_reference]);
  await client.query(`INSERT INTO lifecycle_events(branch_id,tenant_id,actor_user_id,entity_type,entity_id,event_type,previous_state,new_state,metadata)
   SELECT $1,$2,$3,'platform_fee_payment',$4,'platform_fee_payment_approved','pending','approved',$5::jsonb`,
   [row.branch_id||null,row.tenant_id,req.auth!.userId,row.id,JSON.stringify({payoutIntentId:id,amountPence:row.amount_pence})]);
  await client.query(`INSERT INTO notifications(user_id,tenant_id,channel,notification_type,payload,status,sent_at)
   SELECT ba.user_id,$1,'in_app','platform_fee.payment_approved',$2::jsonb,'sent',NOW()
   FROM tenants t JOIN branch_admins ba ON ba.branch_id=t.branch_id AND ba.status='active' WHERE t.id=$1`,
   [row.tenant_id,JSON.stringify({payoutIntentId:id,feePaymentId:row.id})]);
  await client.query('COMMIT');
  res.json({ok:true,data:{id,status:'APPROVED',payoutIntentId:id}});
 }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}));
router.post('/super-admin/payouts/fees/:feeId/reject',requireAuth,asyncRoute(async(req,res)=>{
 superAdminOnly(req);const id=z.string().uuid().parse(req.params.feeId),reason=z.string().trim().min(5).max(500).parse(req.body.reason);
 const result=await pool.query(`UPDATE platform_maintenance_fee_payments SET status='rejected',reviewed_by_user_id=$1,reviewed_at=NOW(),rejection_reason=$2,updated_at=NOW()
  WHERE payout_intent_id=$3 AND status='pending' RETURNING id,branch_id,payout_intent_id,amount_pence`,[req.auth!.userId,reason,id]);
 if(!result.rowCount)throw new AppError({code:'FEE_PAYMENT_NOT_PENDING',httpStatus:409,message:'No pending fee payment was found for review'});
 const row=result.rows[0];
 const tenant=await pool.query("SELECT tenant_id FROM payout_intents WHERE id=$1",[id]);
 await pool.query(`INSERT INTO lifecycle_events(branch_id,tenant_id,actor_user_id,entity_type,entity_id,event_type,previous_state,new_state,metadata)
  VALUES($1,$2,$3,'platform_fee_payment',$4,'platform_fee_payment_rejected','pending','rejected',$5::jsonb)`,
  [row.branch_id,tenant.rows[0]?.tenant_id||null,req.auth!.userId,row.id,JSON.stringify({reason,payoutIntentId:id})]);
 const admins=await pool.query("SELECT user_id FROM branch_admins WHERE branch_id=$1 AND status='active'",[row.branch_id]);
 for(const admin of admins.rows)await pool.query(`INSERT INTO notifications(user_id,channel,notification_type,payload,status,sent_at)
  VALUES($1,'in_app','platform_fee.payment_rejected',$2::jsonb,'sent',NOW())`,
  [admin.user_id,JSON.stringify({payoutIntentId:id,feePaymentId:row.id,reason})]);
 res.json({ok:true,data:{id,status:'REJECTED'}});
}));


router.get('/branch-admin/tenants/:tenantId/members',requireAuth,asyncRoute(async(req,res)=>{
 const tenantId=z.string().uuid().parse(req.params.tenantId);
 const result=await pool.query(`SELECT t.branch_id,tm.id,tm.user_id,tm.position,tm.registration_status,tm.onboarding_status,tm.verification_status,tm.joined_at,
  u.full_name,u.phone_e164,u.email,kr.status AS kyc_status
  FROM tenants t JOIN tenant_members tm ON tm.tenant_id=t.id JOIN users u ON u.id=tm.user_id
  LEFT JOIN LATERAL(SELECT status FROM kyc_records WHERE tenant_member_id=tm.id ORDER BY created_at DESC LIMIT 1) kr ON TRUE
  WHERE t.id=$1 AND tm.registration_status='registered' ORDER BY tm.position`,[tenantId]);
 if(!result.rowCount) {
  const exists=await pool.query("SELECT id,branch_id FROM tenants WHERE id=$1",[tenantId]);
  if(!exists.rowCount)throw new AppError({code:'TENANT_NOT_FOUND',httpStatus:404,message:'Circle group not found'});
  if(req.auth!.role!=='SUPER_ADMIN'){const a=await pool.query("SELECT 1 FROM branch_admins WHERE branch_id=$1 AND user_id=$2 AND status='active'",[exists.rows[0].branch_id,req.auth!.userId]);if(!a.rowCount)throw new AppError({code:'BRANCH_FORBIDDEN',httpStatus:403,message:'You cannot view this circle'});}
  res.json({ok:true,data:[]});return;
 }
 if(req.auth!.role!=='SUPER_ADMIN'){const a=await pool.query("SELECT 1 FROM branch_admins WHERE branch_id=$1 AND user_id=$2 AND status='active'",[result.rows[0].branch_id,req.auth!.userId]);if(!a.rowCount)throw new AppError({code:'BRANCH_FORBIDDEN',httpStatus:403,message:'You cannot view this circle'});}
 res.json({ok:true,data:result.rows.map(r=>({...r,fullName:r.full_name,phone:r.phone_e164,joinedAt:r.joined_at,
  slotNumber:r.position,status:r.verification_status==='approved'?'ACTIVE':String(r.onboarding_status).toUpperCase(),
  kycStatus:r.kyc_status?String(r.kyc_status).toUpperCase():'NOT_SUBMITTED'}))});
}));


router.patch('/super-admin/kyc/:id/reject',requireAuth,asyncRoute(async(req,_res)=>{
 superAdminOnly(req);
 throw new AppError({code:'SAVER_KYC_BRANCH_ADMIN_ONLY',httpStatus:403,message:'Saver KYC is reviewed and rejected only by the Branch Admin. Super Admin authority is limited to Branch Admin KYC.'});
}));

export { router as legacyDashboardRoutes };
