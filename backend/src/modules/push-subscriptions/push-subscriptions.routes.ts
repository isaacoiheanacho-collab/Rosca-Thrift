import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { pool } from '../../db';
import { AppError } from '../../errors/AppError';
import { requireAuth } from '../auth/auth.middleware';
import { env } from '../../config/env';

const router=Router();
const schema=z.object({
 endpoint:z.string().url().max(2048),
 keys:z.object({p256dh:z.string().min(20).max(256),auth:z.string().min(10).max(256)}).strict(),
 expirationTime:z.number().int().positive().nullable().optional()
}).strict();
const asyncRoute=(fn:(req:Request,res:Response)=>Promise<void>)=>(req:Request,res:Response,next:NextFunction)=>{void fn(req,res).catch(next);};

router.get('/vapid-public-key',requireAuth,asyncRoute(async(_req,res)=>{
 if(!env.VAPID_PUBLIC_KEY){throw new AppError({code:'PUSH_DISABLED',httpStatus:503,message:'Browser push notifications are not configured'});}
 res.json({ok:true,data:{publicKey:env.VAPID_PUBLIC_KEY}});
}));
router.get('/',requireAuth,asyncRoute(async(req,res)=>{
 const result=await pool.query(
  'SELECT id,endpoint,expiration_time,created_at,updated_at FROM push_subscriptions WHERE user_id=$1 ORDER BY created_at DESC',
  [req.auth!.userId]);
 res.json({ok:true,data:result.rows});
}));
router.post('/',requireAuth,asyncRoute(async(req,res)=>{
 const input=schema.parse(req.body);
 const result=await pool.query(
  `INSERT INTO push_subscriptions(user_id,endpoint,p256dh,auth,expiration_time)
   VALUES($1,$2,$3,$4,$5)
   ON CONFLICT(endpoint) DO UPDATE SET
    p256dh=EXCLUDED.p256dh,auth=EXCLUDED.auth,expiration_time=EXCLUDED.expiration_time,updated_at=NOW()
   WHERE push_subscriptions.user_id=EXCLUDED.user_id
   RETURNING id,endpoint,expiration_time,created_at,updated_at`,
  [req.auth!.userId,input.endpoint,input.keys.p256dh,input.keys.auth,input.expirationTime??null]);
 if(!result.rowCount) throw new AppError({code:'PUSH_ENDPOINT_IN_USE',httpStatus:409,message:'This browser subscription is already registered to another account'});
 res.status(201).json({ok:true,data:result.rows[0]});
}));
router.delete('/',requireAuth,asyncRoute(async(req,res)=>{
 const endpoint=z.string().url().max(2048).parse(req.body?.endpoint);
 const result=await pool.query('DELETE FROM push_subscriptions WHERE user_id=$1 AND endpoint=$2 RETURNING id',[req.auth!.userId,endpoint]);
 if(!result.rowCount) throw new AppError({code:'PUSH_SUBSCRIPTION_NOT_FOUND',httpStatus:404,message:'Push subscription not found'});
 res.json({ok:true,data:{deleted:true}});
}));
export {router as pushSubscriptionsRoutes};
