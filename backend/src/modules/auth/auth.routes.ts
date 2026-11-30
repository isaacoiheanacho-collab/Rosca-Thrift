import { Router, type Request, type Response, type NextFunction } from 'express';
import { requestOtpSchema, verifyOtpSchema, refreshSchema, logoutSchema, loginSchema, setPasswordSchema, resetPasswordSchema } from './auth.schemas';
import * as service from './auth.service';
import { requireAuth } from './auth.middleware';
import { z } from 'zod';

const router = Router();
const asyncRoute = (fn: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) => { void fn(req, res).catch(next); };
const requestMeta = (req: Request) => ({
  userAgent: req.header('user-agent') ?? null,
  ipAddress: req.ip ?? null,
});

router.post('/otp/request', asyncRoute(async (req, res) => {
  const body = requestOtpSchema.parse(req.body);
  res.status(202).json({ ok: true, data: await service.requestOtp(body.phone, body.purpose) });
}));

router.post('/otp/verify', asyncRoute(async (req, res) => {
  const body = verifyOtpSchema.parse(req.body);
  const data = await service.verifyOtp(body, requestMeta(req));
  res.status(200).json({ ok: true, data });
}));

router.post('/login', asyncRoute(async (req, res) => {
  const body = loginSchema.parse(req.body);
  res.status(200).json({ ok: true, data: await service.login(body, requestMeta(req)) });
}));

router.post('/password/set', requireAuth, asyncRoute(async (req, res) => {
  const body = setPasswordSchema.parse(req.body);
  res.status(200).json({ ok: true, data: await service.setInitialPassword(req.auth!.userId, body.password, requestMeta(req)) });
}));

router.post('/password/reset', asyncRoute(async (req, res) => {
  const body = resetPasswordSchema.parse(req.body);
  res.status(200).json({ ok: true, data: await service.resetPassword(body.resetToken, body.password, requestMeta(req)) });
}));

router.post('/refresh', asyncRoute(async (req, res) => {
  const body = refreshSchema.parse(req.body);
  res.json({ ok: true, data: await service.refreshSession(body.refreshToken) });
}));

router.post('/logout', asyncRoute(async (req, res) => {
  const body = logoutSchema.parse(req.body);
  await service.logout(body.refreshToken);
  res.json({ ok: true, data: { message: 'Session revoked' } });
}));

router.post('/super-admin/bootstrap', requireAuth, asyncRoute(async (req, res) => {
  const body = z.object({ registrationSecret: z.string().min(1).max(512) }).strict().parse(req.body);
  const data = await service.bootstrapSuperAdmin(req.auth!.userId, body.registrationSecret);
  res.json({ ok: true, data });
}));

router.get('/me', requireAuth, asyncRoute(async (req, res) => {
  res.json({ ok: true, data: await service.getProfile(req.auth!.userId) });
}));

export { router as authRoutes };
