import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../../db';
import { AppError } from '../../errors/AppError';
import { requireAuth } from '../auth/auth.middleware';

const router = Router();
const createSchema = z.object({
  name: z.string().trim().min(2).max(120),
  slug: z.string().trim().toLowerCase().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80),
}).strict();
const asyncRoute = (fn: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) => { void fn(req, res).catch(next); };

router.post('/', requireAuth, asyncRoute(async (req, res) => {
  const input = createSchema.parse(req.body);
  const branch = await withTransaction(async (tx) => {
    if(req.auth!.role!=='SUPER_ADMIN'){
      const consents=await tx.query("SELECT COUNT(DISTINCT consent_type)::int AS count FROM user_consents WHERE user_id=$1 AND document_version='2026-11' AND consent_type IN ('terms','privacy')",[req.auth!.userId]);
      if(consents.rows[0].count!==2)throw new AppError({code:'CURRENT_CONSENT_REQUIRED',httpStatus:403,message:'Accept the current Terms and Privacy Policy before creating a community'});
    }
    const existing = await tx.query('SELECT id FROM branches WHERE slug = $1', [input.slug]);
    if (existing.rowCount) throw new AppError({ code: 'BRANCH_SLUG_TAKEN', httpStatus: 409, message: 'That branch address is already in use' });
    const created = await tx.query<{id:string;reference_code:string;name:string;slug:string;status:string;created_at:Date}>(
      'INSERT INTO branches (name, slug, status) VALUES ($1, $2, \'pending\') RETURNING id, reference_code, name, slug, status, created_at',
      [input.name, input.slug],
    );
    const row = created.rows[0];
    await tx.query('INSERT INTO branch_admins (branch_id, user_id) VALUES ($1, $2)', [row.id, req.auth!.userId]);
    await tx.query("UPDATE users SET role = CASE WHEN role = 'SUPER_ADMIN' THEN role ELSE 'BRANCH_ADMIN' END, updated_at = NOW() WHERE id = $1", [req.auth!.userId]);
    await tx.query(
      `INSERT INTO lifecycle_events
        (branch_id, actor_user_id, entity_type, entity_id, event_type, new_state, metadata)
       VALUES ($1, $2, 'branch', $1, 'branch_created', $3, $4::jsonb)`,
      [row.id, req.auth!.userId, row.status, JSON.stringify({ name: row.name, slug: row.slug })],
    );
    return row;
  });
  res.status(201).json({ ok: true, data: branch });
}));


router.get('/:slug/public', asyncRoute(async (req, res) => {
  const slug = z.string().trim().toLowerCase().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).parse(req.params.slug);
  const branch = await pool.query<{id:string;name:string;slug:string;status:string;contact_email:string|null;contact_phone:string|null;about_text:string|null;terms_text:string|null;privacy_text:string|null}>(
    `SELECT b.id,b.name,b.slug,b.status,b.contact_email,b.contact_phone,pc.about_text,pc.terms_text,pc.privacy_text
     FROM branches b LEFT JOIN branch_public_content pc ON pc.branch_id=b.id
     WHERE b.slug=$1 AND b.status='active'`,
    [slug],
  );
  if (!branch.rowCount) throw new AppError({code:'BRANCH_NOT_FOUND',httpStatus:404,message:'Community not found or not active'});
  const configurations = await pool.query(
    `SELECT id,reference_code,name,contribution_amount_pence,frequency,max_co_savers,duration_periods,maintenance_fee_bps
     FROM circle_configurations WHERE branch_id=$1 AND status='active' AND public_join_enabled=TRUE
     ORDER BY created_at DESC`,
    [branch.rows[0].id],
  );
  const b=branch.rows[0];
  res.json({ok:true,data:{id:b.id,name:b.name,slug:b.slug,status:b.status,contactEmail:b.contact_email,contactPhone:b.contact_phone,aboutText:b.about_text||'',branchTerms:b.terms_text||'',branchPrivacy:b.privacy_text||'',branding:null,configurations:configurations.rows}});
}));

router.get('/mine', requireAuth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT b.id, b.name, b.slug, b.status, b.contact_email, b.contact_phone, b.description, b.created_at, ba.status AS admin_status
     FROM branches b JOIN branch_admins ba ON ba.branch_id = b.id
     WHERE ba.user_id = $1 AND ba.status = 'active' ORDER BY b.created_at DESC`,
    [req.auth!.userId],
  );
  res.json({ ok: true, data: result.rows });
}));


async function requireBranchAdmin(branchId:string,userId:string,role:string){
 if(role==='SUPER_ADMIN')return;
 const access=await pool.query("SELECT 1 FROM branch_admins WHERE branch_id=$1 AND user_id=$2 AND status='active'",[branchId,userId]);
 if(!access.rowCount)throw new AppError({code:'BRANCH_FORBIDDEN',httpStatus:403,message:'You do not administer this branch'});
}
router.get('/:branchId/settings',requireAuth,asyncRoute(async(req,res)=>{
 const id=z.string().uuid().parse(req.params.branchId);
 if(req.auth!.role==='BRANCH_ADMIN'||req.auth!.role==='SUPER_ADMIN')await requireBranchAdmin(id,req.auth!.userId,req.auth!.role);
 else {const member=await pool.query(`SELECT 1 FROM tenant_members tm JOIN tenants t ON t.id=tm.tenant_id WHERE t.branch_id=$1 AND tm.user_id=$2 AND tm.registration_status='registered' LIMIT 1`,[id,req.auth!.userId]);if(!member.rowCount)throw new AppError({code:'BRANCH_FORBIDDEN',httpStatus:403,message:'You cannot view this branch'});}
 const result=await pool.query('SELECT b.id,b.reference_code,b.name,b.slug,b.status,b.contact_email,b.contact_phone,b.description,b.created_at,pc.about_text,pc.terms_text,pc.privacy_text FROM branches b LEFT JOIN branch_public_content pc ON pc.branch_id=b.id WHERE b.id=$1',[id]);
 if(!result.rowCount)throw new AppError({code:'BRANCH_NOT_FOUND',httpStatus:404,message:'Branch not found'});
 const row=result.rows[0];
 res.json({ok:true,data:{...row,contactEmail:row.contact_email,contactPhone:row.contact_phone,aboutText:row.about_text ?? row.description,branchTerms:row.terms_text ?? '',branchPrivacy:row.privacy_text ?? '',
  description:row.description,branchId:row.id}});
}));
router.patch('/:branchId/settings',requireAuth,asyncRoute(async(req,res)=>{
 const id=z.string().uuid().parse(req.params.branchId);await requireBranchAdmin(id,req.auth!.userId,req.auth!.role);
 const input=z.object({name:z.string().trim().min(2).max(120),contactEmail:z.string().email().max(254).nullable(),contactPhone:z.string().trim().max(24).nullable(),description:z.string().trim().max(1000).nullable()}).strict().parse(req.body);
 const result=await pool.query(`UPDATE branches SET name=$1,contact_email=$2,contact_phone=$3,description=$4 WHERE id=$5
 RETURNING id,reference_code,name,slug,status,contact_email,contact_phone,description`,[input.name,input.contactEmail,input.contactPhone,input.description,id]);
 res.json({ok:true,data:result.rows[0]});
}));
router.get('/:branchId/admins',requireAuth,asyncRoute(async(req,res)=>{
 const id=z.string().uuid().parse(req.params.branchId);await requireBranchAdmin(id,req.auth!.userId,req.auth!.role);
 const result=await pool.query(`SELECT u.id,u.full_name,u.phone_e164,u.email,ba.status,ba.created_at
 FROM branch_admins ba JOIN users u ON u.id=ba.user_id WHERE ba.branch_id=$1 ORDER BY ba.created_at`,[id]);
 res.json({ok:true,data:result.rows});
}));
router.post('/:branchId/admins',requireAuth,asyncRoute(async(req,res)=>{
 const id=z.string().uuid().parse(req.params.branchId);await requireBranchAdmin(id,req.auth!.userId,req.auth!.role);
 const phone=z.string().regex(/^\+[1-9]\d{6,14}$/).parse(req.body.phone);
 const user=await pool.query("SELECT id,role FROM users WHERE phone_e164=$1",[phone]);
 if(!user.rowCount)throw new AppError({code:'ADMIN_USER_NOT_FOUND',httpStatus:404,message:'That phone number is not registered yet. Ask the person to create an account first.'});
 await pool.query("INSERT INTO branch_admins(branch_id,user_id,status) VALUES($1,$2,'active') ON CONFLICT(branch_id,user_id) DO UPDATE SET status='active'",[id,user.rows[0].id]);
 if(user.rows[0].role!=='SUPER_ADMIN')await pool.query("UPDATE users SET role='BRANCH_ADMIN',updated_at=NOW() WHERE id=$1",[user.rows[0].id]);
 res.status(201).json({ok:true,data:{userId:user.rows[0].id,status:'active'}});
}));
router.patch('/:branchId/admins/:userId',requireAuth,asyncRoute(async(req,res)=>{
 const id=z.string().uuid().parse(req.params.branchId),userId=z.string().uuid().parse(req.params.userId);
 await requireBranchAdmin(id,req.auth!.userId,req.auth!.role);
 if(userId===req.auth!.userId)throw new AppError({code:'SELF_ADMIN_CHANGE_FORBIDDEN',httpStatus:409,message:'You cannot change your own branch administrator access'});
 const status=z.enum(['active','inactive']).parse(req.body.status);
 const result=await pool.query('UPDATE branch_admins SET status=$1 WHERE branch_id=$2 AND user_id=$3 RETURNING branch_id,user_id,status',[status,id,userId]);
 if(!result.rowCount)throw new AppError({code:'BRANCH_ADMIN_NOT_FOUND',httpStatus:404,message:'Branch administrator not found'});
 if(status==='active')await pool.query("UPDATE users SET role='BRANCH_ADMIN',updated_at=NOW() WHERE id=$1 AND role='MEMBER'",[userId]);
 else {
  const remaining=await pool.query("SELECT 1 FROM branch_admins WHERE user_id=$1 AND status='active' LIMIT 1",[userId]);
  if(!remaining.rowCount)await pool.query("UPDATE users SET role='MEMBER',updated_at=NOW() WHERE id=$1 AND role='BRANCH_ADMIN'",[userId]);
 }
 res.json({ok:true,data:result.rows[0]});
}));
export { router as branchesRoutes };
