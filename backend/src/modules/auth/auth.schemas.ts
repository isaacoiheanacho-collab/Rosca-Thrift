import { z } from 'zod';

const phone = z.string().regex(/^\\+[1-9]\\d{6,14}$/, 'Phone must be in E.164 format');
export const passwordSchema = z.string().min(10).max(72)
  .refine((v) => /\\d/.test(v) && /[^A-Za-z0-9]/.test(v), 'Password must contain at least one number and one symbol')
  .refine((v) => Buffer.byteLength(v, 'utf8') <= 72, 'Password is too long');

export const requestOtpSchema = z.object({
  phone,
  purpose: z.enum(['phone_verification', 'password_reset']).default('phone_verification'),
}).strict();

export const verifyOtpSchema = z.object({
  phone,
  code: z.string().regex(/^\\d{6}$/, 'OTP must contain six digits'),
  purpose: z.enum(['phone_verification', 'password_reset']).default('phone_verification'),
}).strict();

export const loginSchema = z.object({ phone, password: z.string().min(1).max(72) }).strict();
export const setPasswordSchema = z.object({ password: passwordSchema }).strict();
export const resetPasswordSchema = z.object({ resetToken: z.string().min(32).max(4096), password: passwordSchema }).strict();

export const refreshSchema = z.object({ refreshToken: z.string().min(32).max(4096) }).strict();
export const logoutSchema = refreshSchema;
export type RequestOtpInput = z.infer<typeof requestOtpSchema>;
export type VerifyOtpInput = z.infer<typeof verifyOtpSchema>;
