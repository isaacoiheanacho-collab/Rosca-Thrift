import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { pool } from '../../db';
import { AppError } from '../../errors/AppError';
import { requireAuth } from '../auth/auth.middleware';
import * as authService from '../auth/auth.service';

const router = Router();
const profileSchema = z.object({
  fullName: z.string().trim().min(2).max(160),
  email: z.string().trim().email().max(254).nullable().optional(),
}).strict();
const asyncRoute = (fn: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) => { void fn(req, res).catch(next); };

router.get('/me', requireAuth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT u.id, u.full_name, u.phone_e164, u.email,
            CASE WHEN u.role = 'MEMBER' THEN 'SAVER' ELSE u.role END AS role,
            u.phone_verified_at, u.created_at,
            CASE
              WHEN u.role = 'BRANCH_ADMIN' THEN (
                SELECT ba.branch_id FROM branch_admins ba
                WHERE ba.user_id = u.id AND ba.status = 'active'
                ORDER BY ba.created_at ASC LIMIT 1
              )
              WHEN u.role = 'MEMBER' THEN (
                SELECT t.branch_id FROM tenant_members tm
                JOIN tenants t ON t.id = tm.tenant_id
                WHERE tm.user_id = u.id AND tm.registration_status = 'registered'
                ORDER BY tm.joined_at DESC LIMIT 1
              )
              ELSE NULL
            END AS branch_id
     FROM users u WHERE u.id = $1`, [req.auth!.userId],
  );
  if (!result.rowCount) throw new AppError({ code: 'USER_NOT_FOUND', httpStatus: 404, message: 'User account not found' });
  const user = result.rows[0];
  res.json({ ok: true, data: {
    id: user.id, fullName: user.full_name, phone: user.phone_e164, email: user.email,
    role: user.role, branchId: user.branch_id, phoneVerified: Boolean(user.phone_verified_at), createdAt: user.created_at,
  }});
}));

router.patch('/me', requireAuth, asyncRoute(async (req, res) => {
  const input = profileSchema.parse(req.body);
  const result = await pool.query(
    `UPDATE users SET full_name = $1, email = COALESCE($2, email), updated_at = NOW()
     WHERE id = $3
     RETURNING id, full_name, phone_e164, email, role, phone_verified_at`,
    [input.fullName, input.email ?? null, req.auth!.userId],
  );
  if (!result.rowCount) throw new AppError({ code: 'USER_NOT_FOUND', httpStatus: 404, message: 'User account not found' });
  const user = result.rows[0];
  res.json({ ok: true, data: {
    id: user.id, fullName: user.full_name, phone: user.phone_e164, email: user.email,
    role: user.role === 'MEMBER' ? 'SAVER' : user.role, phoneVerified: Boolean(user.phone_verified_at),
  }});
}));


router.patch('/me/password', requireAuth, asyncRoute(async(req,res)=>{
 const input=z.object({currentPassword:z.string().min(1).max(256),newPassword:z.string().min(10).max(256)}).strict().parse(req.body);
 const data=await authService.changePassword(req.auth!.userId,input.currentPassword,input.newPassword);
 res.json({ok:true,data});
}));

export { router as usersRoutes };
