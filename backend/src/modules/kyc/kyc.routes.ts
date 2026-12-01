import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import multer from 'multer';
import { randomUUID } from 'node:crypto';
import { pool } from '../../db';
import { AppError } from '../../errors/AppError';
import { requireAuth } from '../auth/auth.middleware';
import { uploadObject, deleteObject, getPresignedDownloadUrl } from '../../utils/s3';
import { encryptSensitiveField, decryptSensitiveField } from '../../utils/secure-fields';

const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, callback) => {
    if (!['image/jpeg', 'image/png'].includes(file.mimetype)) return callback(new AppError({ code: 'KYC_SELFIE_TYPE_INVALID', httpStatus: 400, message: 'Selfie must be a JPEG or PNG image' }));
    callback(null, true);
  },
});
const submitSchema = z.object({
  tenantId: z.string().uuid().optional(),
  legalName: z.string().trim().min(2).max(160),
  accountName: z.string().trim().min(2).max(160),
  bankName: z.string().trim().min(2).max(80),
  accountNumber: z.string().regex(/^\d{8}$/),
  sortCode: z.string().regex(/^\d{6}$/),
}).strict();
const asyncRoute = (fn: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) => { void fn(req, res).catch(next); };

router.post('/', requireAuth, upload.single('selfie'), asyncRoute(async (req, res) => {
  if (!req.file) throw new AppError({ code: 'KYC_SELFIE_REQUIRED', httpStatus: 400, message: 'Upload a profile selfie' });
  const signatureValid = (req.file.mimetype === 'image/jpeg' && req.file.buffer[0] === 0xff && req.file.buffer[1] === 0xd8 && req.file.buffer[2] === 0xff) ||
    (req.file.mimetype === 'image/png' && req.file.buffer.subarray(0, 8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a])));
  if (!signatureValid) throw new AppError({ code: 'KYC_SELFIE_CONTENT_INVALID', httpStatus: 400, message: 'Selfie file content is invalid' });
  const input = submitSchema.parse({
    tenantId: req.body.tenantId || undefined,
    legalName: req.body.legalName,
    accountName: req.body.accountName,
    bankName: req.body.bankName,
    accountNumber: req.body.accountNumber,
    sortCode: req.body.sortCode,
  });
  const user = await pool.query('SELECT full_name,role FROM users WHERE id=$1',[req.auth!.userId]);
  if (!user.rowCount) throw new AppError({code:'USER_NOT_FOUND',httpStatus:404,message:'User account not found'});
  if (input.legalName.trim().toLowerCase() !== String(user.rows[0].full_name).trim().toLowerCase()) {
    throw new AppError({code:'KYC_LEGAL_NAME_MISMATCH',httpStatus:400,message:'Legal name must match the verified account name'});
  }
  if (req.auth!.role !== 'BRANCH_ADMIN' && input.accountName.trim().toLowerCase() !== input.legalName.trim().toLowerCase()) {
    throw new AppError({code:'KYC_ACCOUNT_NAME_MISMATCH',httpStatus:400,message:'Payout account name must match the legal name'});
  }
  let branchId:string,tenantMemberId:string|null=null,existingBranchKycId:string|null=null;
  if (req.auth!.role === 'BRANCH_ADMIN') {
    const branch=await pool.query("SELECT branch_id FROM branch_admins WHERE user_id=$1 AND status='active' ORDER BY created_at LIMIT 1",[req.auth!.userId]);
    if(!branch.rowCount)throw new AppError({code:'BRANCH_NOT_FOUND',httpStatus:404,message:'No active branch is assigned to this administrator'});
    branchId=branch.rows[0].branch_id;
    const existing=await pool.query("SELECT id,status FROM kyc_records WHERE branch_id=$1 AND user_id=$2 AND tenant_member_id IS NULL ORDER BY created_at DESC LIMIT 1",[branchId,req.auth!.userId]);
    if(existing.rowCount && existing.rows[0].status!=='rejected')throw new AppError({code:'KYC_ALREADY_SUBMITTED',httpStatus:409,message:'Your branch KYC is already submitted or approved'});
    if(existing.rowCount)existingBranchKycId=existing.rows[0].id;
  } else {
    if(!input.tenantId)throw new AppError({code:'TENANT_ID_REQUIRED',httpStatus:400,message:'Select your circle before submitting KYC'});
    const member=await pool.query(`SELECT tm.id,t.branch_id,t.status AS tenant_status FROM tenant_members tm
      JOIN tenants t ON t.id=tm.tenant_id WHERE tm.tenant_id=$1 AND tm.user_id=$2 AND tm.registration_status='registered'`,
      [input.tenantId,req.auth!.userId]);
    if(!member.rowCount)throw new AppError({code:'TENANT_MEMBERSHIP_NOT_FOUND',httpStatus:404,message:'Your membership in this circle was not found'});
    if(member.rows[0].tenant_status==='active')throw new AppError({code:'ONBOARDING_LOCKED',httpStatus:409,message:'This circle has already activated'});
    branchId=member.rows[0].branch_id;tenantMemberId=member.rows[0].id;
    const existing=await pool.query("SELECT id,status FROM kyc_records WHERE tenant_member_id=$1 ORDER BY created_at DESC LIMIT 1",[tenantMemberId]);
    if(existing.rowCount && ['submitted','under_review','approved'].includes(existing.rows[0].status))
      throw new AppError({code:'KYC_ALREADY_SUBMITTED',httpStatus:409,message:'Your KYC for this circle is already submitted or approved'});
  }
  const key='kyc/'+req.auth!.userId+'/'+randomUUID()+(req.file.mimetype==='image/png'?'.png':'.jpg');
  await uploadObject(key,req.file.buffer,req.file.mimetype);
  try {
    const values=[req.auth!.userId,tenantMemberId,branchId,'manual:'+randomUUID(),input.legalName,input.accountName,input.bankName,
      encryptSensitiveField(input.sortCode),encryptSensitiveField(input.accountNumber),key];
    const result=existingBranchKycId
      ? await pool.query(`UPDATE kyc_records SET status='submitted',provider='manual',provider_reference=$4,submitted_at=NOW(),
          reviewed_at=NULL,reviewed_by_user_id=NULL,legal_name=$5,account_name=$6,bank_name=$7,
          sort_code_ciphertext=$8,account_number_ciphertext=$9,selfie_storage_key=$10
         WHERE id=$11 RETURNING id,tenant_member_id,branch_id,status,submitted_at`,[...values,existingBranchKycId])
      : await pool.query(`INSERT INTO kyc_records
          (user_id,tenant_member_id,branch_id,status,provider,provider_reference,submitted_at,legal_name,account_name,bank_name,sort_code_ciphertext,account_number_ciphertext,selfie_storage_key)
          VALUES($1,$2,$3,'submitted','manual',$4,NOW(),$5,$6,$7,$8,$9,$10)
          RETURNING id,tenant_member_id,branch_id,status,submitted_at`,values);
    if(tenantMemberId)await pool.query("UPDATE tenant_members SET onboarding_status='submitted' WHERE id=$1",[tenantMemberId]);
    await pool.query(`INSERT INTO lifecycle_events(branch_id,tenant_id,actor_user_id,entity_type,entity_id,event_type,new_state,metadata)
      VALUES($1,$2,$3,'kyc_record',$4,'kyc_submitted','submitted',$5::jsonb)`,
      [branchId,tenantMemberId?input.tenantId:null,req.auth!.userId,result.rows[0].id,JSON.stringify({branchAdmin:!tenantMemberId,bankName:input.bankName})]);
    res.status(201).json({ok:true,data:result.rows[0]});
  } catch(error) {
    await deleteObject(key).catch(()=>undefined);
    throw error;
  }
}));

router.get('/me', requireAuth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT kr.id,kr.tenant_member_id,kr.branch_id,kr.status,kr.provider,kr.provider_reference,
      kr.submitted_at,kr.reviewed_at,kr.legal_name,kr.account_name,kr.bank_name,
      kr.sort_code_ciphertext,kr.account_number_ciphertext,kr.selfie_storage_key,
      t.id AS tenant_id,t.tenant_sequence,b.name AS branch_name
     FROM kyc_records kr
     LEFT JOIN tenant_members tm ON tm.id=kr.tenant_member_id
     LEFT JOIN tenants t ON t.id=tm.tenant_id
     LEFT JOIN branches b ON b.id=COALESCE(kr.branch_id,t.branch_id)
     WHERE kr.user_id=$1 ORDER BY kr.created_at DESC`,[req.auth!.userId]);
  res.json({ok:true,data:await Promise.all(result.rows.map(async r=>({
    id:r.id,tenantId:r.tenant_id,status:r.status==='approved'?'APPROVED':r.status==='rejected'?'REJECTED':
      r.status==='under_review'?'PENDING':'PENDING',
    provider:r.provider,providerReference:r.provider_reference,submittedAt:r.submitted_at,reviewedAt:r.reviewed_at,
    legalName:r.legal_name,accountName:r.account_name,bankName:r.bank_name,
    sortCode:r.sort_code_ciphertext?decryptSensitiveField(r.sort_code_ciphertext):null,
    accountNumber:r.account_number_ciphertext?decryptSensitiveField(r.account_number_ciphertext):null,
    selfieUrl:r.selfie_storage_key?await getPresignedDownloadUrl(r.selfie_storage_key,300):null,branchName:r.branch_name,tenantSequence:r.tenant_sequence
  }))) });
}));

router.get('/branch/:branchId/pending', requireAuth, asyncRoute(async (req, res) => {
  const branchId = z.string().uuid().parse(req.params.branchId);
  if (req.auth!.role !== 'BRANCH_ADMIN') {
    throw new AppError({ code: 'BRANCH_ADMIN_REQUIRED', httpStatus: 403, message: 'Only the Branch Admin can review saver KYC for this community' });
  }
  const access = await pool.query(
    "SELECT 1 FROM branch_admins WHERE branch_id = $1 AND user_id = $2 AND status = 'active'",
    [branchId, req.auth!.userId],
  );
  if (!access.rowCount) throw new AppError({ code: 'BRANCH_FORBIDDEN', httpStatus: 403, message: 'You cannot review KYC for this branch' });
  const result = await pool.query(
    `SELECT kr.id, kr.user_id, kr.tenant_member_id, kr.status, kr.provider,
            kr.provider_reference, kr.submitted_at, u.full_name, u.phone_e164,
            t.id AS tenant_id, t.tenant_sequence, tm.position
     FROM kyc_records kr
     JOIN users u ON u.id = kr.user_id
     JOIN tenant_members tm ON tm.id = kr.tenant_member_id
     JOIN tenants t ON t.id = tm.tenant_id
     WHERE t.branch_id = $1 AND kr.status IN ('submitted', 'under_review')
     ORDER BY kr.submitted_at ASC`,
    [branchId],
  );
  res.json({ ok: true, data: result.rows });
}));

export { router as kycRoutes };
