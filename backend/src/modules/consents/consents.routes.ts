import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../../db';
import { requireAuth } from '../auth/auth.middleware';

const router=Router();
const schema=z.object({
  consents:z.array(z.object({
    type:z.enum(['terms','privacy']),
    version:z.string().trim().min(1).max(80),
    accepted:z.literal(true),
  }).strict()).min(2).max(2),
}).strict().refine(v=>new Set(v.consents.map(c=>c.type)).size===2,'Accept both Terms and Privacy Policy');
const asyncRoute=(fn:(req:Request,res:Response)=>Promise<void>)=>(req:Request,res:Response,next:NextFunction)=>{void fn(req,res).catch(next);};

router.get('/me',requireAuth,asyncRoute(async(req,res)=>{
 const result=await pool.query(
  'SELECT consent_type,document_version,accepted_at FROM user_consents WHERE user_id=$1 ORDER BY accepted_at DESC',
  [req.auth!.userId]);
 res.json({ok:true,data:result.rows});
}));
router.post('/',requireAuth,asyncRoute(async(req,res)=>{
 const input=schema.parse(req.body);
 const accepted=await withTransaction(async(tx)=>{
  const rows=[];
  for(const item of input.consents){
   const result=await tx.query(
    `INSERT INTO user_consents(user_id,consent_type,document_version,ip_address,user_agent)
     VALUES($1,$2,$3,$4,$5)
     ON CONFLICT(user_id,consent_type,document_version) DO NOTHING
     RETURNING consent_type,document_version,accepted_at`,
    [req.auth!.userId,item.type,item.version,req.ip||null,req.header('user-agent')||null]);
   if(result.rowCount) rows.push(result.rows[0]);
   else {
    const existing=await tx.query(
     'SELECT consent_type,document_version,accepted_at FROM user_consents WHERE user_id=$1 AND consent_type=$2 AND document_version=$3',
     [req.auth!.userId,item.type,item.version]);
    rows.push(existing.rows[0]);
   }
  }
  return rows;
 });
 res.status(201).json({ok:true,data:accepted});
}));
export {router as consentsRoutes};
